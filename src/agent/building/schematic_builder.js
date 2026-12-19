import { Vec3 } from 'vec3';
import * as world from '../library/world.js';
import * as skills from '../library/skills.js';
import * as mc from '../../utils/mcdata.js';
import { compressPhaseToCommands } from './schematic_compiler.js';

const REPLACEABLE = new Set([
    'air', 'cave_air', 'void_air', 'short_grass', 'tall_grass', 'grass',
    'fern', 'large_fern', 'dead_bush', 'dandelion', 'poppy', 'oxeye_daisy',
    'snow', 'water', 'flowing_water', 'vine', 'leaf_litter', 'wildflowers',
]);

function isReplaceableName(name) {
    return !name || REPLACEABLE.has(name);
}

function findGroundY(bot, x, z, refY) {
    const startY = Math.min(319, Math.round(refY) + 8);
    const minY = Math.max(-64, Math.round(refY) - 12);
    for (let y = startY; y >= minY; y--) {
        const blk = bot.blockAt(new Vec3(x, y, z));
        const above = bot.blockAt(new Vec3(x, y + 1, z));
        if (blk && !isReplaceableName(blk.name) && (!above || isReplaceableName(above.name))) {
            return y + 1;
        }
    }
    return Math.round(refY);
}

function detectBuildSite(bot, schematic) {
    const botPos = bot.entity.position.floored();
    const players = world.getNearbyPlayerNames(bot);
    let viewerPos = botPos;
    if (players.length > 0) {
        const pEntity = Object.values(bot.entities).find(e => e.type === 'player' && e.username === players[0]);
        if (pEntity?.position) viewerPos = pEntity.position.floored();
    }

    // Place the build offset away from the player/bot so neither is trapped inside it.
    const dx = botPos.x - viewerPos.x;
    const dz = botPos.z - viewerPos.z;
    let dirX = 0, dirZ = 1, preferredEntrance = 'north';
    if (Math.abs(dx) > Math.abs(dz)) {
        dirX = dx >= 0 ? 1 : -1;
        dirZ = 0;
        preferredEntrance = dirX > 0 ? 'west' : 'east';
    } else if (dz !== 0) {
        dirX = 0;
        dirZ = dz >= 0 ? 1 : -1;
        preferredEntrance = dirZ > 0 ? 'north' : 'south';
    } else {
        // Fallback: use bot yaw to place in front of where the bot looks
        const yaw = bot.entity.yaw ?? 0;
        const lookX = -Math.sin(yaw);
        const lookZ = -Math.cos(yaw);
        if (Math.abs(lookX) > Math.abs(lookZ)) {
            dirX = lookX >= 0 ? 1 : -1;
            preferredEntrance = dirX > 0 ? 'west' : 'east';
        } else {
            dirZ = lookZ >= 0 ? 1 : -1;
            preferredEntrance = dirZ > 0 ? 'north' : 'south';
        }
    }

    const sizeX = schematic.size?.x ?? 15;
    const sizeZ = schematic.size?.z ?? 15;
    const gap = 3;

    let ox, oz;
    if (dirX > 0) {
        ox = Math.max(viewerPos.x, botPos.x) + gap;
        oz = botPos.z - Math.floor(sizeZ / 2);
    } else if (dirX < 0) {
        ox = Math.min(viewerPos.x, botPos.x) - gap - sizeX;
        oz = botPos.z - Math.floor(sizeZ / 2);
    } else if (dirZ > 0) {
        ox = botPos.x - Math.floor(sizeX / 2);
        oz = Math.max(viewerPos.z, botPos.z) + gap;
    } else {
        ox = botPos.x - Math.floor(sizeX / 2);
        oz = Math.min(viewerPos.z, botPos.z) - gap - sizeZ;
    }

    // Sample terrain heights across footprint corners + center to pick median ground Y
    const samples = [
        findGroundY(bot, ox + 2, oz + 2, botPos.y),
        findGroundY(bot, ox + sizeX - 3, oz + 2, botPos.y),
        findGroundY(bot, ox + 2, oz + sizeZ - 3, botPos.y),
        findGroundY(bot, ox + sizeX - 3, oz + sizeZ - 3, botPos.y),
        findGroundY(bot, ox + Math.floor(sizeX / 2), oz + Math.floor(sizeZ / 2), botPos.y),
    ].sort((a, b) => a - b);

    const oy = samples[Math.floor(samples.length / 2)];
    return { origin: new Vec3(ox, oy, oz), preferredEntrance };
}

export function chooseSiteOrientation(bot) {
    const botPos = bot.entity.position.floored();
    const players = world.getNearbyPlayerNames(bot);
    if (players.length > 0) {
        const pEntity = Object.values(bot.entities).find(e => e.type === 'player' && e.username === players[0]);
        if (pEntity?.position) {
            const pPos = pEntity.position.floored();
            const dx = botPos.x - pPos.x;
            const dz = botPos.z - pPos.z;
            if (Math.abs(dx) >= Math.abs(dz)) {
                return dx >= 0 ? 'west' : 'east';
            }
            return dz >= 0 ? 'north' : 'south';
        }
    }
    return 'south';
}

async function canUseServerCommands(bot) {
    if (bot.modes?.isOn?.('cheat')) return true;
    // Probe one harmless /fill air above build height when in creative mode
    if (bot.game?.gameMode !== 'creative') return false;
    const p = bot.entity.position.floored();
    const probeY = Math.min(318, p.y + 40);
    const existing = bot.blockAt(new Vec3(p.x, probeY, p.z));
    if (existing && existing.name !== 'air') return false;
    const reply = await skills.runCommand(bot, `/fill ${p.x} ${probeY} ${p.z} ${p.x} ${probeY} ${p.z} air`);
    if (!reply) return true;
    return !/unknown|incomplete|permission|not allowed|must be.*op/i.test(reply);
}

async function runCommandRateLimited(bot, cmd, delayMs = 20) {
    if (bot.interrupt_code) return false;
    bot.chat(cmd);
    if (delayMs > 0) {
        await new Promise(resolve => setTimeout(resolve, delayMs));
    }
    return true;
}

async function buildWithCommands(bot, schematic, origin) {
    const ox = origin.x, oy = origin.y, oz = origin.z;
    const blocks = schematic.blocks;
    let commandCount = 0;

    // 0. Clear build envelope in 1 batched /fill command (or Y-slices if > 32768 blocks)
    if (schematic.clearBox) {
        const cb = schematic.clearBox;
        const area = (cb.x2 - cb.x1 + 1) * (cb.z2 - cb.z1 + 1);
        const maxSliceH = Math.max(1, Math.floor(32768 / Math.max(1, area)));
        for (let y = cb.y1; y <= cb.y2; y += maxSliceH) {
            if (bot.interrupt_code) return { built: false, interrupted: true, commandCount };
            const yEnd = Math.min(cb.y2, y + maxSliceH - 1);
            await runCommandRateLimited(
                bot,
                `/fill ${ox + cb.x1} ${oy + y} ${oz + cb.z1} ${ox + cb.x2} ${oy + yEnd} ${oz + cb.z2} air`,
                25
            );
            commandCount++;
        }
    }

    // 1. Stilts: only fill where ground underneath perimeter is open/replaceable
    const stiltBlocks = blocks.filter(b => {
        if (!b.stilt) return false;
        const existing = bot.blockAt(new Vec3(ox + b.x, oy + b.y, oz + b.z));
        return !existing || isReplaceableName(existing.name);
    });
    for (const s of stiltBlocks) {
        if (bot.interrupt_code) return { built: false, interrupted: true, commandCount };
        await runCommandRateLimited(bot, `/setblock ${ox + s.x} ${oy + s.y} ${oz + s.z} ${s.block}`, 15);
        commandCount++;
    }

    // 2. Phases 0..3 using 3D greedy /fill boxes + remaining single /setblock commands
    for (const phase of [0, 1, 2, 3]) {
        const { fills, singles } = compressPhaseToCommands(blocks, phase);
        for (const box of fills) {
            if (bot.interrupt_code) return { built: false, interrupted: true, commandCount };
            // Minecraft /fill allows max 32768 blocks per command
            const cmd = `/fill ${ox + box.x1} ${oy + box.y1} ${oz + box.z1} ${ox + box.x2} ${oy + box.y2} ${oz + box.z2} ${box.block}`;
            await runCommandRateLimited(bot, cmd, 25);
            commandCount++;
        }

        // Pair doors (lower + upper) and beds (head + foot) back-to-back without tick gaps
        for (let i = 0; i < singles.length; i++) {
            if (bot.interrupt_code) return { built: false, interrupted: true, commandCount };
            const s = singles[i];
            const isDoorLower = s.block.includes('_door') && s.block.includes('half=lower');
            const isDoorUpper = s.block.includes('_door') && s.block.includes('half=upper');
            const isBedPart = s.block.includes('_bed');
            const delay = (isDoorLower || isBedPart) ? 0 : 18;
            await runCommandRateLimited(bot, `/setblock ${ox + s.x} ${oy + s.y} ${oz + s.z} ${s.block}`, delay);
            commandCount++;
            if (isDoorUpper) {
                await new Promise(resolve => setTimeout(resolve, 18));
            }
        }
    }

    return { built: true, mode: 'commands', commandCount };
}

async function fastPlacePhysical(bot, blockSpec, wx, wy, wz) {
    const baseName = blockSpec.split('[')[0];
    if (baseName === 'air') {
        const existing = bot.blockAt(new Vec3(wx, wy, wz));
        if (!existing || isReplaceableName(existing.name)) return true;
        return await skills.breakBlockAt(bot, wx, wy, wz);
    }

    const targetPos = new Vec3(wx, wy, wz);
    const existing = bot.blockAt(targetPos);
    if (existing && existing.name === baseName) return true;
    if (existing && !isReplaceableName(existing.name)) {
        await skills.breakBlockAt(bot, wx, wy, wz);
    }

    let itemName = baseName;
    if (itemName.startsWith('potted_')) itemName = 'flower_pot';
    let item = bot.inventory.findInventoryItem(itemName);
    if (!item && bot.game?.gameMode === 'creative') {
        const made = mc.makeItem(itemName, 1);
        if (!made) return false;
        await bot.creative.setInventorySlot(36, made);
        item = bot.inventory.findInventoryItem(itemName);
    }
    if (!item) return false;

    const dirs = [
        new Vec3(0, -1, 0),
        new Vec3(0, 0, -1),
        new Vec3(0, 0, 1),
        new Vec3(1, 0, 0),
        new Vec3(-1, 0, 0),
        new Vec3(0, 1, 0),
    ];
    let buildOff = null;
    let face = null;
    for (const d of dirs) {
        const nb = bot.blockAt(targetPos.plus(d));
        if (nb && !isReplaceableName(nb.name)) {
            buildOff = nb;
            face = new Vec3(-d.x, -d.y, -d.z);
            break;
        }
    }
    if (!buildOff) return false;

    const eye = bot.entity.position.offset(0, bot.entity.eyeHeight ?? 1.62, 0);
    if (eye.distanceTo(targetPos.offset(0.5, 0.5, 0.5)) > 4.4) {
        await skills.goToPosition(bot, wx, wy, wz, 3);
    }

    try {
        await bot.equip(item, 'hand');
        await bot.lookAt(buildOff.position.offset(0.5, 0.5, 0.5), true);
        await bot.placeBlock(buildOff, face);
        await new Promise(resolve => setTimeout(resolve, 45));
        return true;
    } catch {
        return false;
    }
}

async function buildPhysically(bot, schematic, origin) {
    const ox = origin.x, oy = origin.y, oz = origin.z;
    const toPlace = schematic.blocks.filter(b => !b.stilt);

    if (bot.game?.gameMode !== 'creative') {
        const inv = world.getInventoryCounts(bot);
        const missing = [];
        for (const [mat, needed] of Object.entries(schematic.materialCounts || {})) {
            const have = inv[mat] || 0;
            if (have < needed) missing.push(`${mat}: need ${needed}, have ${have}`);
        }
        if (missing.length > 0) {
            skills.log(bot, `Missing materials for survival schematic build: ${missing.slice(0, 8).join('; ')}.`);
        }
    }

    let placed = 0;
    let skipped = 0;
    for (const b of toPlace) {
        if (bot.interrupt_code) return { built: false, interrupted: true, placed, skipped };
        const ok = await fastPlacePhysical(bot, b.block, ox + b.x, oy + b.y, oz + b.z);
        if (ok) placed++;
        else skipped++;
    }
    return { built: true, mode: 'physical', placed, skipped };
}

export async function constructSchematicInWorld(bot, schematic, options = {}) {
    const startMs = Date.now();
    const { origin } = detectBuildSite(bot, schematic);
    const useCommands = options.forcePhysical ? false : await canUseServerCommands(bot);

    skills.log(
        bot,
        `Building "${schematic.meta?.title || 'House'}" (${schematic.meta?.style}, ${schematic.meta?.footprint}, ${schematic.meta?.roof_type} roof, ${schematic.totalPlacedBlocks} blocks) at (${origin.x}, ${origin.y}, ${origin.z}) via ${useCommands ? 'fast command schematic mode' : 'physical mode'}.`
    );

    const res = useCommands
        ? await buildWithCommands(bot, schematic, origin)
        : await buildPhysically(bot, schematic, origin);

    const elapsedSec = ((Date.now() - startMs) / 1000).toFixed(1);
    if (res.interrupted) {
        skills.log(bot, `Build interrupted after ${elapsedSec}s.`);
        return { ...res, origin, elapsedSec };
    }

    skills.log(
        bot,
        `Finished "${schematic.meta?.title}" in ${elapsedSec}s at (${origin.x}, ${origin.y}, ${origin.z}) (${useCommands ? `${res.commandCount} batched commands` : `${res.placed} blocks placed, ${res.skipped} skipped`}).`
    );
    return { ...res, origin, elapsedSec };
}
