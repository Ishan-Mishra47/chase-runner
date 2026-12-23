import { Color, DoubleSide, FrontSide, Mesh, MeshStandardMaterial, Object3D } from "three";

/**
 * The exported map carries no colour: every one of its 185 materials has
 * `baseColorFactor = [0,0,0,1]` and there are no textures (the Blender node
 * setups did not survive the glTF export, and the source .blend is not in the
 * repo). The material names did survive, and they are descriptive, so the
 * palette is rebuilt here from the names.
 *
 * Rules are ordered — the first substring match wins, so put specific tokens
 * (`Sign_Red`) above generic ones (`Sign`).
 */
const RULES: [test: RegExp, colour: number][] = [
  // --- gameplay tile colours; these must stay clearly distinguishable -------
  [/^Tile_Red/i, 0xd6392f],
  [/^Tile_Orange/i, 0xe8802a],
  [/^Tile_Yellow/i, 0xefc233],
  [/^Tile_Green/i, 0x4aa657],
  [/^Tile_Cyan/i, 0x3fb8bf],
  [/^Tile_Blue/i, 0x3566c4],
  [/^Tile_Purple/i, 0x7a4bbd],
  [/^Tile_Magenta/i, 0xc63f95],

  // --- ground -------------------------------------------------------------
  [/Grass_Shade_1/i, 0x6d9b44],
  [/Grass_Shade_2/i, 0x5f8f3f],
  [/Grass_Shade_3/i, 0x6f9f47],
  [/Grass_Shade_4/i, 0x7aa851],
  [/Grass_Shade_5/i, 0x86b25c],
  [/IslandGrass|LawnBase|Grass/i, 0x6b9c46],
  [/Asphalt|Carriageway/i, 0x3b3f45],
  [/LineWhite|Dot_White|Track_Line/i, 0xe9ecef],
  [/Curb|Kerb|Nosing|Curb_Stone/i, 0xbdb7ac],
  [/Sidewalk|Paving_Light|Footpath_Paving|PlazaPave|Alley_Paving/i, 0xc9c3b6],
  [/Paving_Dark|Footpath_Joint|PlazaJoint|Alley_Joint/i, 0x9d978b],
  [/Track_Red/i, 0xb4553f],
  [/PlaySand/i, 0xe0cf9f],
  [/Soil|Mulch/i, 0x5a4433],
  [/GroundBase|Placeholder_Ground/i, 0x6f8f52],
  [/Stone|Limestone|ConcRiser|ConcWall|ConcStep|StageTop/i, 0xbfb9ac],

  // --- water --------------------------------------------------------------
  [/Water_Foam|Foam/i, 0xeaf4f7],
  [/Water/i, 0x4f8fb0],

  // --- planting (keep above generic `Canopy` awning rule!) -----------------
  [/Tree_CanopyLight/i, 0x7cb342],
  [/Tree_CanopyMid/i, 0x4d8b3b],
  [/Placeholder_Canopy(?!Shadow)/i, 0x3f7836],
  [/PalmCoconut/i, 0x5c3a21],

  // --- buildings ----------------------------------------------------------
  [/Wall_Tan|Wall_Warm|Coursing|BaseCourse/i, 0xc4a984],
  [/Wall_Grey|Wall_DarkGray|Parapet|Ledge|StoneTrim|Cornice/i, 0x9c9a94],
  [/Roof_A|Roof_B|Roof_C|Roof_D|RoofTerrace|StairHead|Penthouse/i, 0x6b6560],
  [/Roof_Shingle/i, 0x7d4a3a],
  [/Roof_Pink/i, 0xc98a92],
  [/RoofGreen|RoofPlanter|PlanterGreen|Pergola|Hedge|Shrub|Plant/i, 0x4f7c46],
  [/Window|WinGlass|ShopGlass|Glass|Louvre/i, 0x6c96b2],
  [/WinLit/i, 0x99bcd2],
  [/Sconce|Lamp_Head|LampHead|Floodlight|Fixture|BollardLit/i, 0xffe9b0],
  [/WinFrame|Shopfront|Canopy(?!Shadow)|SignBand|Frame/i, 0x8a7f72],
  [/Sign_Red/i, 0xcf3b34],
  [/Sign_Blu/i, 0x3667b8],
  [/Sign_Ylw|Flag_Yellow|Slide_Yellow|Rung_Yellow|Sail_Yellow/i, 0xe8c341],
  [/Sign_Org|Sail_Orange/i, 0xdd8235],
  [/BldgB_SignText/i, 0xc8c2b6],
  [/SignText|Banner_Black|Iron_Black|Rubber_Black|Ink/i, 0x24262a],
  [/ServiceDoor|Shutter/i, 0x74797e],

  // --- vehicles and street furniture --------------------------------------
  [/Car_Tyre/i, 0x22242a],
  [/Car_Glass|Bus_Window|BusStop_Glass/i, 0x9dbccd],
  [/Car_Rim/i, 0xbec3c9],
  [/Car_Chrome/i, 0xd8dde3],
  [/Car_Headlight/i, 0xfff5cc],
  [/Car_Taillight/i, 0xc92a2a],
  [/Car_Amber/i, 0xf2991c],
  [/Car_Trim/i, 0x26292e],
  [/Car_Blue|Tower_Blue|Sail_Blue/i, 0x2f5fb0],
  [/Car_Red|Slide_Red|PlayEdge_Red|SignalRed|Hold_Red/i, 0xc4382f],
  [/Car_White/i, 0xe6e6e6],
  [/Car_Tan|Rope_Tan|Cushion_Beige/i, 0xc9ab84],
  [/Car_Silver|Steel|Steel_Light|Bronze|ChampagneGold|MastBase/i, 0xa9adb2],
  [/Car_Dark/i, 0x3a3f47],
  [/Bus_Yellow/i, 0xe3b02c],
  [/Bus_Trim|BusStop_Frame|BusStop_Roof|Railing|Bollard|Pole|Grate|Bin/i, 0x565b61],
  [/Bench_Teak/i, 0x8c5b36],
  [/Crate_Trim/i, 0x5b3c22],
  [/SignalGreen|Hold_Green|Spinner_Green|Cushion_ForestGreen/i, 0x3f9a4a],
  [/SignalAmber/i, 0xe0a02a],
  [/SignalHousing|Dumpster|BinLid|Pipe|Crate/i, 0x4a5057],

  // --- planting -----------------------------------------------------------
  [/Tree_CanopyLight/i, 0x7cb342],
  [/Tree_CanopyMid/i, 0x4d8b3b],
  [/PalmCoconut/i, 0x5c3a21],
  [/Leaf|Canopy|BushShade_1/i, 0x4e7f3e],
  [/BushShade_2/i, 0x568a45],
  [/BushShade_3/i, 0x5f954c],
  [/BushShade_4/i, 0x679d53],
  [/LeafHighlight/i, 0x7fb35f],
  [/Trunk|Teak|Oak|Walnut|Wood|Deck|PalmTrunk/i, 0x6b4b32],
  [/PalmFrond/i, 0x4f8a3c],
  [/CanopyShadow/i, 0x2f5228],
  [/Flower_Pink|Dot_Pink|Rose/i, 0xd96a9a],
  [/Flower_Yellow|Dot_Yellow|Hold_Yellow/i, 0xe9cd52],
  [/Flower_White|WhiteRose/i, 0xf1f0ea],
  [/Flower_Purple|Lavender/i, 0x8f6fc0],
  [/Cushion_Olive/i, 0x8a8a4e],
  [/Hold_Blue/i, 0x3566c4],
  [/Char_Hair/i, 0x2b2320],
  [/Char_Body/i, 0xe8c3a0],
  [/Rider_Horse/i, 0x9c5a3c],
  [/Rider_Car/i, 0xd6453a],
  [/Rider_Duck/i, 0xf2c94c],
  [/Rider_/i, 0xc98f5a],
];

const FALLBACK = 0xb0aca4;

const GLASS_MATERIAL = /Window|WinGlass|WinLit|ShopGlass|Car_Glass|Bus_Window|BusStop_Glass|Louvre/i;
const METAL_MATERIAL = /Steel|Bronze|MastBase|Railing|Pole|Shutter|Iron_Black|Car_Rim|Car_Chrome/i;
const PAINTED_VEHICLE = /Car_(Red|Blue|White|Tan|Silver|Dark)|Bus_Yellow/i;
const VEHICLE_HEADLIGHT = /Car_Headlight/i;
const VEHICLE_TAILLIGHT = /Car_Taillight/i;
const VEHICLE_AMBER = /Car_Amber/i;
const WATER_SURFACE = /Water|Foam/i;
const TITLE_GLOW = /ChampagneGold/i;
const CREST_BRONZE = /Placeholder_Bronze/i;
const THIN_TWO_SIDED = /PalmFrond|Flag|Sail|Leaf|Canopy|Shrub|Plant|Bush|Glass|Window|Louvre/i;
const FLUSH_TEXT = /SignText|ChampagneGold/i;
const FLUSH_GLASS = /Window|WinGlass|ShopGlass|WinLit/i;
const FLUSH_DETAIL =
  /WinFrame|Shopfront|Sign|Shutter|ServiceDoor|Ledge|Trim|Cornice|Parapet|Louvre|LineWhite|Dot_White|Joint/i;

function styleSceneryMaterial(m: MeshStandardMaterial) {
  m.color = new Color(colourForMaterial(m.name));
  m.emissive.setHex(0x000000);
  m.emissiveIntensity = 1;
  m.metalness = 0;

  if (TITLE_GLOW.test(m.name)) {
    // Make the "RANG CHASE" gate title outside the park glow warmly.
    m.color = new Color(0xffe484);
    m.emissive = new Color(0xffc93c);
    m.emissiveIntensity = 2.6;
    m.roughness = 0.25;
    m.metalness = 0.4;
  } else if (CREST_BRONZE.test(m.name)) {
    m.emissive = new Color(0xffa833);
    m.emissiveIntensity = 0.45;
    m.roughness = 0.32;
    m.metalness = 0.5;
  } else if (VEHICLE_HEADLIGHT.test(m.name)) {
    m.emissive = new Color(0xfff1b8);
    m.emissiveIntensity = 0.85;
    m.roughness = 0.18;
    m.metalness = 0.1;
  } else if (VEHICLE_TAILLIGHT.test(m.name)) {
    m.emissive = new Color(0xd62828);
    m.emissiveIntensity = 0.55;
    m.roughness = 0.22;
    m.metalness = 0.08;
  } else if (VEHICLE_AMBER.test(m.name)) {
    m.emissive = new Color(0xf49d1a);
    m.emissiveIntensity = 0.45;
    m.roughness = 0.24;
    m.metalness = 0.08;
  } else if (WATER_SURFACE.test(m.name)) {
    m.roughness = 0.08;
    m.metalness = 0.1;
  } else if (GLASS_MATERIAL.test(m.name)) {
    m.roughness = 0.14;
    m.metalness = 0.18;
  } else if (/Car_Chrome/i.test(m.name)) {
    m.roughness = 0.16;
    m.metalness = 0.88;
  } else if (/Car_Rim/i.test(m.name)) {
    m.roughness = 0.28;
    m.metalness = 0.72;
  } else if (METAL_MATERIAL.test(m.name)) {
    m.roughness = 0.36;
    m.metalness = 0.45;
  } else if (PAINTED_VEHICLE.test(m.name)) {
    m.roughness = 0.28;
    m.metalness = 0.15;
  } else {
    m.roughness = 0.88;
  }

  // Bias thin architectural trims, windows, signs, and road markings forward
  // in the depth buffer with tiered priority to prevent Z-fighting.
  if (FLUSH_TEXT.test(m.name)) {
    m.polygonOffset = true;
    m.polygonOffsetFactor = -3;
    m.polygonOffsetUnits = -3;
  } else if (FLUSH_GLASS.test(m.name)) {
    m.polygonOffset = true;
    m.polygonOffsetFactor = -2;
    m.polygonOffsetUnits = -2;
  } else if (FLUSH_DETAIL.test(m.name)) {
    m.polygonOffset = true;
    m.polygonOffsetFactor = -1;
    m.polygonOffsetUnits = -1;
  }

  // Avoid double-sided self-shadow acne on solid meshes; keep DoubleSide only
  // for thin open sheets (palm fronds, sails, flags, foliage).
  m.shadowSide = THIN_TWO_SIDED.test(m.name) ? DoubleSide : FrontSide;
}

export function colourForMaterial(name: string): number {
  for (const [test, colour] of RULES) if (test.test(name)) return colour;
  return FALLBACK;
}

/**
 * Rewrites every material in the map to a calibrated PBR colour. Materials are
 * shared across thousands of nodes, so this touches each one once.
 */
export function applyPalette(root: Object3D, tileColourOf?: (o: Object3D) => string | null) {
  const seen = new Set<MeshStandardMaterial>();
  // Pool tile materials purely by (assigned colour, face culling side) so all
  // 2,110 tiles share just ~8–16 materials instead of ~2,600 clones!
  const tileMatPool = new Map<string, MeshStandardMaterial>();
  root.traverse((obj) => {
    const mesh = obj as Mesh;
    if (!mesh.isMesh) return;
    const tileColour = tileColourOf?.(mesh);
    if (tileColour) {
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      const next = (mats as MeshStandardMaterial[]).map((src) => {
        if (!src) return src;
        const key = `${tileColour}|${src.side}`;
        let own = tileMatPool.get(key);
        if (!own) {
          own = new MeshStandardMaterial({
            name: `TileMat_${tileColour}`,
            color: new Color(colourForMaterial(`Tile_${tileColour}`)),
            roughness: 0.82,
            metalness: 0.02,
            side: src.side,
            shadowSide: FrontSide,
          });
          tileMatPool.set(key, own);
        }
        return own;
      });
      mesh.material = Array.isArray(mesh.material) ? next : next[0];
      return;
    }
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const next = (mats as MeshStandardMaterial[]).map((m) => {
      if (!m) return m;
      if (!seen.has(m)) {
        seen.add(m);
        styleSceneryMaterial(m);
      }
      return m;
    });
    mesh.material = Array.isArray(mesh.material) ? next : next[0];
  });
}
