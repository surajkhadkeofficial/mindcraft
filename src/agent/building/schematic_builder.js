import { Vec3 } from 'vec3';
import * as world from '../library/world.js';
import * as skills from '../library/skills.js';
import * as mc from '../../utils/mcdata.js';
import settings from '../settings.js';
import { compressPhaseToCommands } from './schematic_compiler.js';

export const MAX_SAFE_REACH = 4.2;
const BOT_HALF_WIDTH = 0.31;
const BOT_HEIGHT = 1.81;
const DEFAULT_PLACE_DELAY_MS = 135;
const DEFAULT_PLACE_JITTER_MS = 55;
const SLOT_SETTLE_MS = 60;

const INTERACTIVE_EXACT = new Set([
    'chest', 'trapped_chest', 'ender_chest', 'barrel', 'furnace', 'blast_furnace',
    'smoker', 'crafting_table', 'anvil', 'chipped_anvil', 'damaged_anvil',
    'hopper', 'dispenser', 'dropper', 'brewing_stand', 'enchanting_table',
    'lectern', 'cartography_table', 'loom', 'smithing_table', 'stonecutter',
    'grindstone', 'beacon', 'composter', 'cauldron', 'water_cauldron',
    'lava_cauldron', 'lever', 'note_block', 'repeater', 'comparator',
    'bell', 'jukebox', 'daylight_detector', 'respawn_anchor', 'crafter',
]);

export function isInteractiveBlock(name) {
    const base = String(name || '').split('[')[0];
    return INTERACTIVE_EXACT.has(base) ||
        base.endsWith('_door') ||
        base.endsWith('_trapdoor') ||
        base.endsWith('_fence_gate') ||
        base.endsWith('_shulker_box') ||
        base.endsWith('_bed') ||
        base.endsWith('_button');
}

export function overlapsBotHitbox(botPos, wx, wy, wz) {
    if (!botPos) return false;
    return (
        wx < botPos.x + BOT_HALF_WIDTH &&
        wx + 1 > botPos.x - BOT_HALF_WIDTH &&
        wy < botPos.y + BOT_HEIGHT &&
        wy + 1 > botPos.y &&
        wz < botPos.z + BOT_HALF_WIDTH &&
        wz + 1 > botPos.z - BOT_HALF_WIDTH
    );
}

const NEIGHBOR_DIRS = [
    { d: new Vec3(0, -1, 0), supportBonus: 0.45 }, // ground/below first
    { d: new Vec3(0, 0, -1), supportBonus: 0.15 },
    { d: new Vec3(0, 0, 1), supportBonus: 0.15 },
    { d: new Vec3(1, 0, 0), supportBonus: 0.15 },
    { d: new Vec3(-1, 0, 0), supportBonus: 0.15 },
    { d: new Vec3(0, 1, 0), supportBonus: 0.0 },
];

/**
 * Selects a legitimate, anti-cheat-safe block face to place against:
 *  - strictly within safe survival reach (<= 4.2 blocks from eyes)
 *  - back-face culled ((eye - clickPoint) . faceNormal > 0.02)
 *  - unoccluded by raycast (when raycastFn is provided)
 */
export function selectPlacementFace(eyePos, targetPos, getBlock, raycastFn = null, maxReach = MAX_SAFE_REACH) {
    let best = null;
    for (const { d, supportBonus } of NEIGHBOR_DIRS) {
        const nbPos = targetPos.plus(d);
        const nb = getBlock(nbPos);
        if (!nb || isReplaceableName(nb.name)) continue;

        const face = new Vec3(d.x ? -d.x : 0, d.y ? -d.y : 0, d.z ? -d.z : 0);
        const clickPoint = new Vec3(
            nbPos.x + 0.5 + face.x * 0.5,
            nbPos.y + 0.5 + face.y * 0.5,
            nbPos.z + 0.5 + face.z * 0.5
        );
        const toEye = eyePos.minus(clickPoint);
        const dist = toEye.norm();
        if (dist <= 0.01 || dist > maxReach) continue;

        const dot = toEye.x * face.x + toEye.y * face.y + toEye.z * face.z;
        if (dot <= 0.02) continue; // back-face culled (cannot click through solid block)

        if (raycastFn) {
            const dir = clickPoint.minus(eyePos).scaled(1 / dist);
            const hit = raycastFn(eyePos, dir, dist + 0.15);
            if (hit?.position) {
                const sameBlock =
                    Math.floor(hit.position.x) === Math.floor(nbPos.x) &&
                    Math.floor(hit.position.y) === Math.floor(nbPos.y) &&
                    Math.floor(hit.position.z) === Math.floor(nbPos.z);
                if (!sameBlock) continue; // occluded by another solid block
            }
        }

        const score = supportBonus + (dot / dist) * 0.6 - dist * 0.05;
        if (!best || score > best.score) {
            best = { buildOff: nb, neighborPos: nbPos, face, clickPoint, dist, score };
        }
    }
    return best;
}

/**
 * Orders blocks bottom-up and support-first (BFS frontier per phase/layer)
 * so physical placement attaches to existing solid blocks instead of air.
 */
export function orderBlocksForPhysicalBuild(blocks) {
    const filtered = blocks.filter(b => !b.stilt);
    const byKey = new Map();
    const keyOf = (x, y, z) => `${x},${y},${z}`;
    const remaining = new Set();
    for (const b of filtered) {
        const k = keyOf(b.x, b.y, b.z);
        byKey.set(k, b);
        remaining.add(k);
    }

    const placed = new Set();
    const ordered = [];
    const dirs = [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]];

    for (const phase of [0, 1, 2, 3]) {
        const phaseItems = filtered
            .filter(b => (b.phase ?? 1) === phase)
            .sort((a, b) => a.y - b.y || a.z - b.z || a.x - b.x);
        const pending = new Set(phaseItems.map(b => keyOf(b.x, b.y, b.z)));

        while (pending.size > 0) {
            const ready = [];
            for (const k of pending) {
                const b = byKey.get(k);
                if (b.y === 0 || placed.has(keyOf(b.x, b.y - 1, b.z)) || dirs.some(([dx, dy, dz]) => placed.has(keyOf(b.x + dx, b.y + dy, b.z + dz)))) {
                    ready.push(b);
                }
            }
            if (ready.length === 0) {
                // Fallback to lowest remaining block in this phase to keep progress moving
                const nextLowest = phaseItems.find(b => pending.has(keyOf(b.x, b.y, b.z)));
                ready.push(nextLowest);
            }
            ready.sort((a, b) => a.y - b.y || a.z - b.z || a.x - b.x);
            for (const b of ready) {
                const k = keyOf(b.x, b.y, b.z);
                if (!pending.has(k)) continue;
                pending.delete(k);
                remaining.delete(k);
                placed.add(k);
                ordered.push(b);
            }
        }
    }
    return ordered;
}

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

function wrapAngleRad(angle) {
    while (angle > Math.PI) angle -= Math.PI * 2;
    while (angle < -Math.PI) angle += Math.PI * 2;
    return angle;
}

async function sleep(ms) {
    if (ms > 0) await new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Smooth multi-step rotation toward the exact clicked face point so anti-cheat
 * never flags instant yaw/pitch snaps (KillAura/Scaffold/Rotation).
 */
async function smoothLookAt(bot, targetPoint) {
    if (!bot.entity) return;
    const eye = bot.entity.position.offset(0, bot.entity.eyeHeight ?? 1.62, 0);
    const dx = targetPoint.x - eye.x;
    const dy = targetPoint.y - eye.y;
    const dz = targetPoint.z - eye.z;
    const horiz = Math.hypot(dx, dz);
    const goalYaw = Math.atan2(-dx, -dz);
    const goalPitch = Math.max(-Math.PI / 2 + 0.01, Math.min(Math.PI / 2 - 0.01, Math.atan2(dy, Math.max(1e-4, horiz))));

    const startYaw = bot.entity.yaw ?? 0;
    const startPitch = bot.entity.pitch ?? 0;
    const dYaw = wrapAngleRad(goalYaw - startYaw);
    const dPitch = goalPitch - startPitch;
    const maxAngle = Math.max(Math.abs(dYaw), Math.abs(dPitch));
    const steps = maxAngle > 1.2 ? 4 : maxAngle > 0.45 ? 3 : 2;

    for (let i = 1; i <= steps; i++) {
        if (bot.interrupt_code) return;
        const t = i / steps;
        const ease = 1 - Math.pow(1 - t, 2);
        const yaw = startYaw + dYaw * ease;
        const pitch = startPitch + dPitch * ease;
        await bot.look(yaw, pitch, false);
        if (i < steps) await sleep(52); // stays aligned with 50ms server tick packet throttle
    }
}

function jitteredClickPoint(clickPoint, face) {
    const j1 = (Math.random() - 0.5) * 0.16;
    const j2 = (Math.random() - 0.5) * 0.16;
    return new Vec3(
        clickPoint.x + (face.x === 0 ? j1 : 0),
        clickPoint.y + (face.y === 0 ? (face.x === 0 ? j2 : j1) : 0),
        clickPoint.z + (face.z === 0 ? j2 : 0)
    );
}

async function waitForGroundSettle(bot, timeoutMs = 180) {
    const start = Date.now();
    while (bot.entity && !bot.entity.onGround && !bot.entity.isInWater && Date.now() - start < timeoutMs) {
        if (bot.interrupt_code) return;
        await sleep(30);
    }
}

async function stepAwayFromTarget(bot, wx, wy, wz) {
    const candidates = [
        [2, 0], [-2, 0], [0, 2], [0, -2],
        [2, 2], [-2, 2], [2, -2], [-2, -2],
    ];
    for (const [dx, dz] of candidates) {
        const sx = wx + dx, sz = wz + dz;
        const feet = bot.blockAt(new Vec3(sx, wy, sz));
        const head = bot.blockAt(new Vec3(sx, wy + 1, sz));
        const floor = bot.blockAt(new Vec3(sx, wy - 1, sz));
        if (floor && !isReplaceableName(floor.name) && isReplaceableName(feet?.name) && isReplaceableName(head?.name)) {
            await skills.goToPosition(bot, sx, wy, sz, 0.7);
            return true;
        }
    }
    return false;
}

async function waitForBlockChange(bot, pos, expectedBaseName, timeoutMs = 140) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        const cur = bot.blockAt(pos);
        if (cur && cur.name === expectedBaseName) return true;
        await sleep(25);
    }
    const cur = bot.blockAt(pos);
    return !!cur && cur.name === expectedBaseName;
}

function getSafeDelayMs(options = {}) {
    const configured = Number(options.placeDelayMs ?? settings.block_place_delay ?? 0);
    const base = Math.max(DEFAULT_PLACE_DELAY_MS, Number.isFinite(configured) ? configured : 0);
    return base + Math.floor(Math.random() * DEFAULT_PLACE_JITTER_MS);
}

async function placeBlockWithPhysics(bot, blockSpec, wx, wy, wz, options = {}) {
    const baseName = blockSpec.split('[')[0];
    const targetPos = new Vec3(wx, wy, wz);
    if (baseName === 'air') {
        const existing = bot.blockAt(targetPos);
        if (!existing || isReplaceableName(existing.name)) return { ok: true };
        const broke = await skills.breakBlockAt(bot, wx, wy, wz);
        return { ok: !!broke, retry: !broke };
    }

    const existing = bot.blockAt(targetPos);
    if (existing && existing.name === baseName) return { ok: true };
    if (existing && !isReplaceableName(existing.name)) {
        await skills.breakBlockAt(bot, wx, wy, wz);
    }

    // Never place a solid block inside the bot's own physics hitbox (SelfPlace / Phase flag)
    if (overlapsBotHitbox(bot.entity?.position, wx, wy, wz)) {
        await stepAwayFromTarget(bot, wx, wy, wz);
        if (overlapsBotHitbox(bot.entity?.position, wx, wy, wz)) {
            return { ok: false, retry: true };
        }
    }

    let itemName = baseName;
    if (itemName.startsWith('potted_')) itemName = 'flower_pot';
    if (itemName === 'farmland') itemName = 'dirt';
    let item = bot.inventory.findInventoryItem(itemName);
    if (!item && bot.game?.gameMode === 'creative') {
        const made = mc.makeItem(itemName, 1);
        if (!made) return { ok: false, retry: false };
        await bot.creative.setInventorySlot(36, made);
        await sleep(55);
        item = bot.inventory.findInventoryItem(itemName);
    }
    if (!item) return { ok: false, retry: false };

    const getBlock = (p) => bot.blockAt(p);
    const raycastFn = bot.world?.raycast ? (o, d, len) => bot.world.raycast(o, d, len) : null;
    const eyeNow = () => bot.entity.position.offset(0, bot.entity.eyeHeight ?? 1.62, 0);

    let placement = selectPlacementFace(eyeNow(), targetPos, getBlock, raycastFn, MAX_SAFE_REACH);
    if (!placement) {
        // Walk within honest survival reach using real pathfinder physics (never fly-teleport!)
        const distNow = eyeNow().distanceTo(targetPos.offset(0.5, 0.5, 0.5));
        if (distNow > MAX_SAFE_REACH - 0.3 || distNow < 1.2) {
            await skills.goToPosition(bot, wx, wy, wz, 2.6);
            await waitForGroundSettle(bot);
            placement = selectPlacementFace(eyeNow(), targetPos, getBlock, raycastFn, MAX_SAFE_REACH);
        }
        // Try once without occlusion only if the target itself is directly adjacent (< 2.5m)
        if (!placement) {
            return { ok: false, retry: true };
        }
    }

    let sneakingForBlock = false;
    try {
        await waitForGroundSettle(bot);
        if (!bot.heldItem || bot.heldItem.name !== item.name) {
            await bot.equip(item, 'hand');
            await sleep(SLOT_SETTLE_MS);
        }

        const aimPoint = jitteredClickPoint(placement.clickPoint, placement.face);
        await smoothLookAt(bot, aimPoint);

        if (isInteractiveBlock(placement.buildOff.name)) {
            bot.setControlState('sneak', true);
            sneakingForBlock = true;
            await sleep(55);
        }

        bot.swingArm?.('right');
        await bot.placeBlock(placement.buildOff, placement.face);
        const confirmed = await waitForBlockChange(bot, targetPos, itemName, 140);
        await sleep(getSafeDelayMs(options));
        return { ok: confirmed || (bot.blockAt(targetPos)?.name === baseName), retry: !confirmed };
    } catch {
        return { ok: false, retry: true };
    } finally {
        if (sneakingForBlock) {
            bot.setControlState('sneak', false);
        }
    }
}

async function buildPhysically(bot, schematic, origin, options = {}) {
    const ox = origin.x, oy = origin.y, oz = origin.z;
    const prevPhysics = bot.physicsEnabled;
    bot.physicsEnabled = true;

    const ordered = orderBlocksForPhysicalBuild(schematic.blocks);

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
    let queue = ordered;

    try {
        for (let pass = 0; pass < 2 && queue.length > 0; pass++) {
            const deferred = [];
            let passPlaced = 0;
            for (const b of queue) {
                if (bot.interrupt_code) return { built: false, interrupted: true, placed, skipped };
                const res = await placeBlockWithPhysics(bot, b.block, ox + b.x, oy + b.y, oz + b.z, options);
                if (res.ok) {
                    placed++;
                    passPlaced++;
                } else if (res.retry && pass === 0) {
                    deferred.push(b);
                } else {
                    skipped++;
                }
            }
            if (passPlaced === 0) {
                skipped += deferred.length;
                break;
            }
            queue = deferred;
        }
    } finally {
        bot.setControlState?.('sneak', false);
        if (prevPhysics !== undefined) bot.physicsEnabled = prevPhysics;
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
        : await buildPhysically(bot, schematic, origin, options);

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
