import fs from 'node:fs/promises';
import path from 'node:path';
import { Gemini } from '../../models/gemini.js';
import { compileBlueprintToSchematic } from './schematic_compiler.js';

const ARCHITECT_SYSTEM_PROMPT = `You are a master Minecraft architect and structural engineer designing bespoke, realistic, highly detailed Minecraft builds—NEVER ugly plain cubes or raw box slop.
Given the player's build request, first decide the best category:
- "house": homes, cottages, villas, cabins, mansions, apartments, treehouses.
- "farm": crop farms, greenhouses, sugarcane/bamboo farms, melon/pumpkin farms, cactus farms, tree orchards, animal barns/pastures, mob grinder towers.
- "structure": any other building or landmark—towers, watchtowers, wizard towers, castles, bridges, windmills, fountains, lighthouses, temples, shrines, nether portal monuments, warehouses, docks, pavilions, statues, arenas.

Category rules:
1. If category === "house":
   - Choose footprint ("L_shape", "T_shape", "stepped_modern", or "rectangle") and roof_type ("gable", "hip", "modern_flat", "pagoda", or "a_frame").
   - Pick rich, harmonizing Minecraft 1.21+ blocks in palette (foundation, frame, wall, wall_accent, floor, floor_upper, roof_stairs, roof_slab, roof_block, window, shutter, door, fence, light, chimney, carpet, bed).
   - Set width 9..17, depth 9..15, stories 1 or 2, story_height 4 or 5, has_porch, has_chimney, has_balcony, has_garden.
   - Optionally add creative exterior/rooftop features in custom_ops.

2. If category === "farm":
   - Choose farm_type from: "crop_farm", "greenhouse", "sugarcane_farm", "bamboo_farm", "melon_pumpkin_farm", "animal_barn", "cactus_farm", "tree_farm", "mob_farm".
   - Specify crop (e.g. "wheat", "carrots", "potatoes", "beetroots", "mixed") and harmonizing palette (foundation, frame, fence, light).
   - Optionally add custom_ops for extra silos, paths, or waterwheels.

3. If category === "structure":
   - Design the ENTIRE structure creatively in local coordinates (x: 0..24, y: 0..32, z: 0..24; ground level y=0) using the "ops" array (12 to 60 expressive geometric operations)!
   - EVERY op MUST specify ALL required integer coordinates (NEVER omit y1, y2, cx, cz, or height; structures must connect continuously from y=0 upward with no floating disconnected layers!).
   - Available ops:
     * {"op":"fill","x1":0,"y1":0,"z1":0,"x2":10,"y2":0,"z2":10,"block":"stone_bricks"}
     * {"op":"hollow","x1":1,"y1":1,"z1":1,"x2":9,"y2":6,"z2":9,"block":"stone_bricks"}
     * {"op":"wall_ring","x1":1,"y1":10,"z1":1,"x2":9,"y2":11,"z2":9,"block":"stone_bricks","crenellated":true}
     * {"op":"cylinder","cx":6,"cz":6,"y1":0,"y2":14,"radius":4,"block":"stone_bricks","hollow":true}
     * {"op":"cone","cx":6,"cz":6,"y1":15,"radius":5,"height":6,"block":"deepslate_tile_stairs","hollow":true}
     * {"op":"dome","cx":6,"cz":6,"y1":12,"radius":4,"height":4,"block":"purple_stained_glass","hollow":true}
     * {"op":"arch","x1":2,"y1":0,"z1":2,"x2":14,"y2":4,"z2":6,"axis":"x","block":"stone_bricks"}
     * {"op":"roof_gable","x1":0,"y1":6,"z1":0,"x2":10,"z2":10,"stairs":"spruce_stairs","slab":"spruce_slab","wall":"oak_planks"}
     * {"op":"spiral_stairs","cx":6,"cz":6,"y1":1,"y2":13,"radius":2,"block":"oak_slab"}
     * {"op":"stairs_run","x1":5,"y1":1,"z1":10,"dx":0,"dy":1,"dz":-1,"count":5,"block":"stone_brick_stairs[facing=north]"}
     * {"op":"line","x1":6,"y1":8,"z1":10,"x2":6,"y2":14,"z2":10,"block":"spruce_fence"}
     * {"op":"set","x1":6,"y1":1,"z1":10,"block":"spruce_door[facing=north,half=lower]"} (and set y1+1 with half=upper!)
   - Always include ground base (y1=0), structural walls/cylinders spanning full height (e.g. y1=1..14), windows/slits, entrance door, interior stairs/ladders, lighting (lantern/sea_lantern), and roof/crown.

Return ONLY valid JSON matching the schema—no markdown fences or commentary.`;

const GEOM_OP_SCHEMA = {
    type: 'object',
    properties: {
        op: {
            type: 'string',
            enum: ['fill', 'hollow', 'wall_ring', 'cylinder', 'cone', 'dome', 'arch', 'roof_gable', 'spiral_stairs', 'stairs_run', 'line', 'pillar', 'set'],
        },
        x1: { type: 'integer' },
        y1: { type: 'integer' },
        z1: { type: 'integer' },
        x2: { type: 'integer' },
        y2: { type: 'integer' },
        z2: { type: 'integer' },
        cx: { type: 'integer' },
        cz: { type: 'integer' },
        radius: { type: 'integer' },
        height: { type: 'integer' },
        hollow: { type: 'boolean' },
        crenellated: { type: 'boolean' },
        axis: { type: 'string', enum: ['x', 'z'] },
        dx: { type: 'integer' },
        dy: { type: 'integer' },
        dz: { type: 'integer' },
        count: { type: 'integer' },
        block: { type: 'string' },
        stairs: { type: 'string' },
        slab: { type: 'string' },
        wall: { type: 'string' },
    },
    required: ['op'],
};

const BLUEPRINT_SCHEMA = {
    type: 'object',
    properties: {
        category: { type: 'string', enum: ['house', 'farm', 'structure'] },
        title: { type: 'string' },
        style: { type: 'string' },
        // House fields
        footprint: { type: 'string', enum: ['rectangle', 'L_shape', 'T_shape', 'stepped_modern'] },
        roof_type: { type: 'string', enum: ['gable', 'hip', 'modern_flat', 'pagoda', 'a_frame'] },
        width: { type: 'integer' },
        depth: { type: 'integer' },
        stories: { type: 'integer' },
        story_height: { type: 'integer' },
        foundation_height: { type: 'integer' },
        entrance_side: { type: 'string', enum: ['south', 'north', 'east', 'west'] },
        has_porch: { type: 'boolean' },
        has_chimney: { type: 'boolean' },
        has_balcony: { type: 'boolean' },
        has_garden: { type: 'boolean' },
        // Farm fields
        farm_type: {
            type: 'string',
            enum: ['crop_farm', 'greenhouse', 'sugarcane_farm', 'bamboo_farm', 'melon_pumpkin_farm', 'animal_barn', 'cactus_farm', 'tree_farm', 'mob_farm'],
        },
        crop: { type: 'string' },
        // Structure fields
        structure_type: { type: 'string' },
        ops: { type: 'array', items: GEOM_OP_SCHEMA },
        palette: {
            type: 'object',
            properties: {
                foundation: { type: 'string' },
                frame: { type: 'string' },
                wall: { type: 'string' },
                wall_accent: { type: 'string' },
                floor: { type: 'string' },
                floor_upper: { type: 'string' },
                roof_stairs: { type: 'string' },
                roof_slab: { type: 'string' },
                roof_block: { type: 'string' },
                window: { type: 'string' },
                shutter: { type: 'string' },
                door: { type: 'string' },
                fence: { type: 'string' },
                light: { type: 'string' },
                chimney: { type: 'string' },
                carpet: { type: 'string' },
                bed: { type: 'string' },
            },
        },
        custom_ops: { type: 'array', items: GEOM_OP_SCHEMA },
    },
    required: ['category', 'title', 'style'],
};

function parseJsonLoose(raw) {
    let text = String(raw || '').trim();
    if (text.startsWith('```')) {
        text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    }
    return JSON.parse(text);
}

function heuristicBlueprintFromPrompt(prompt, context = {}) {
    const p = String(prompt || '').toLowerCase();

    // 1. Detect Farm requests
    if (/\bfarm\b|greenhouse|crop|wheat|carrot|potato|beetroot|sugarcane|sugar cane|cane|bamboo|melon|pumpkin|cactus|barn|pasture|\bpen\b|coop|stable|orchard|mob grinder|mob tower|spawner|grinder|\bxp\b|iron farm|gold farm|creeper farm|slime farm|wool farm|kelp farm|berry farm/.test(p)) {
        let farm_type = 'crop_farm';
        let crop = 'mixed';
        if (/greenhouse|glass/.test(p)) farm_type = 'greenhouse';
        else if (/sugarcane|sugar cane|\bcane\b/.test(p)) farm_type = 'sugarcane_farm';
        else if (/bamboo/.test(p)) farm_type = 'bamboo_farm';
        else if (/melon|pumpkin/.test(p)) farm_type = 'melon_pumpkin_farm';
        else if (/barn|animal|cow|sheep|pig|chicken|horse|pasture|stable|coop|\bpen\b|wool/.test(p)) farm_type = 'animal_barn';
        else if (/cactus/.test(p)) farm_type = 'cactus_farm';
        else if (/tree|orchard|wood|sapling/.test(p)) farm_type = 'tree_farm';
        else if (/mob|xp|grinder|spawner|creeper|iron farm|gold farm|slime/.test(p)) farm_type = 'mob_farm';

        if (/wheat/.test(p)) crop = 'wheat';
        else if (/carrot/.test(p)) crop = 'carrots';
        else if (/potato/.test(p)) crop = 'potatoes';
        else if (/beet/.test(p)) crop = 'beetroots';

        return {
            category: 'farm',
            title: prompt ? String(prompt).slice(0, 60) : 'Irrigated Farm',
            style: farm_type,
            farm_type,
            crop,
            entrance_side: context.preferredEntrance || 'south',
        };
    }

    // 2. Detect Structure requests (non-house)
    if (/tower|castle|keep|fort|citadel|wall|gate|bridge|windmill|\bmill\b|fountain|temple|shrine|chapel|cathedral|church|statue|obelisk|lighthouse|pyramid|portal|dock|pier|harbor|warehouse|storage room|trading hall|gazebo|pavilion|monument|arch|archway|arena|\bwell\b|silo/.test(p)) {
        let structure_type = 'watchtower';
        if (/bridge/.test(p)) structure_type = 'bridge';
        else if (/fountain|\bwell\b/.test(p)) structure_type = 'fountain';
        else if (/windmill|\bmill\b/.test(p)) structure_type = 'windmill';
        return {
            category: 'structure',
            title: prompt ? String(prompt).slice(0, 60) : 'Custom Structure',
            style: structure_type,
            structure_type,
            entrance_side: context.preferredEntrance || 'south',
        };
    }

    // 3. House requests (incl. starter base, hut, shack, bunker)
    const stories = /2[- ]?stor|two[- ]?stor|mansion|manor|villa|large|big|palace/.test(p) ? 2 : 1;
    let style = 'cottage';
    let footprint = 'L_shape';
    let roof_type = 'gable';
    if (/modern|villa|quartz|concrete|glass|luxury|minimal/.test(p)) {
        style = 'modern';
        footprint = stories === 2 ? 'stepped_modern' : 'L_shape';
        roof_type = 'modern_flat';
    } else if (/japan|pagoda|zen|tea|asian|cherry|bamboo/.test(p)) {
        style = 'japanese';
        footprint = 'T_shape';
        roof_type = 'pagoda';
    } else if (/medieval|manor|tudor|stone|tavern/.test(p)) {
        style = 'medieval';
        footprint = 'L_shape';
        roof_type = 'gable';
    } else if (/nordic|viking|cabin|a[- ]?frame|alpine/.test(p)) {
        style = 'nordic';
        footprint = 'rectangle';
        roof_type = 'a_frame';
    } else if (/desert|sand|adobe|mesa/.test(p)) {
        style = 'desert';
        footprint = 'L_shape';
        roof_type = 'modern_flat';
    }
    return {
        category: 'house',
        title: prompt ? String(prompt).slice(0, 60) : 'Custom Architectural House',
        style,
        footprint,
        roof_type,
        width: stories === 2 ? 15 : 13,
        depth: stories === 2 ? 13 : 11,
        stories,
        story_height: 4,
        foundation_height: 1,
        entrance_side: context.preferredEntrance || 'south',
        has_porch: true,
        has_chimney: roof_type !== 'modern_flat',
        has_balcony: stories === 2,
        has_garden: true,
    };
}

function slugify(name) {
    return String(name || 'build')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 40) || 'build';
}

export async function designHouseSchematic(prompt, context = {}) {
    const version = context.version || '1.21.11';
    const agentName = context.agentName || 'gemini';
    const model = context.model instanceof Gemini
        ? context.model
        : new Gemini('gemini-3-flash-preview', null, { thinkingConfig: { thinkingLevel: 'HIGH' } });

    const userMsg = [
        `Build Request: ${prompt || 'Build a detailed cozy house'}`,
        context.biome ? `Biome: ${context.biome}` : null,
        context.preferredEntrance ? `Preferred Entrance Facing (toward player): ${context.preferredEntrance}` : null,
        context.gamemode ? `Gamemode: ${context.gamemode}` : null,
        `Target Minecraft Version: ${version}`,
        'Classify as house, farm, or structure and design a rich, non-slop architectural blueprint JSON now.',
    ].filter(Boolean).join('\n');

    let blueprint;
    let usedFallback = false;
    try {
        const raw = typeof model.sendJsonRequest === 'function'
            ? await model.sendJsonRequest([{ role: 'user', content: userMsg }], ARCHITECT_SYSTEM_PROMPT, BLUEPRINT_SCHEMA)
            : await model.sendRequest([{ role: 'user', content: userMsg }], ARCHITECT_SYSTEM_PROMPT);
        blueprint = parseJsonLoose(raw);
    } catch (err) {
        console.warn('Gemini architectural reasoning failed, using heuristic blueprint fallback:', err?.message || err);
        blueprint = heuristicBlueprintFromPrompt(prompt, context);
        usedFallback = true;
    }

    if (context.preferredEntrance && !blueprint.entrance_side) {
        blueprint.entrance_side = context.preferredEntrance;
    } else if (context.forceEntrance) {
        blueprint.entrance_side = context.forceEntrance;
    }

    const schematic = compileBlueprintToSchematic(blueprint, { version });

    const schematicsDir = path.resolve(`./bots/${agentName}/schematics`);
    await fs.mkdir(schematicsDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `${stamp}_${slugify(schematic.meta.title)}.json`;
    const filePath = path.join(schematicsDir, filename);

    await fs.writeFile(filePath, JSON.stringify({ blueprint, schematic }, null, 2), 'utf8');

    return {
        blueprint,
        schematic,
        filePath,
        usedFallback,
    };
}

export async function loadSchematicFromFile(filePath, version = '1.21.11', agentName = null) {
    let resolved = path.resolve(filePath);
    let buf;
    try {
        buf = await fs.readFile(resolved);
    } catch (err) {
        if (err?.code === 'ENOENT' && agentName && typeof agentName === 'string' && !/[\\/\0]/.test(agentName) && agentName !== '.' && agentName !== '..') {
            const safeBase = path.basename(filePath);
            resolved = path.resolve(`./bots/${agentName}/schematics`, safeBase);
            buf = await fs.readFile(resolved);
        } else {
            throw err;
        }
    }
    const { parseAnySchematic } = await import('./schematic_parser.js');
    return await parseAnySchematic(buf, path.basename(resolved), version);
}
