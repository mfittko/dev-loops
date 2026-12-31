// The config files that decide gate behavior. The ADR tripwire scans them; spec lint and the config readers use the same list.
import { CONFIG_VARIANTS } from "@dev-loops/core/config";

export const GATE_CONFIG_PATH = "packages/core/src/config/extension-defaults.yaml";
// The repo-root devloops config-source family — every filename
// loadDevLoopConfig (packages/core/src/config/config.mts) itself probes, in
// its own probe order: the bare `.devloops` and its `.yaml`/`.yml`/`.json`
// variants. A proportionality-field change landing in ANY one of these is
// exactly as decision-shaped as a change to the bare filename — scanning only
// the bare name would let a repo bypass the ADR requirement by simply
// authoring `.devloops.yaml` instead.
export const DEVLOOPS_CONFIG_PATHS = Object.freeze(CONFIG_VARIANTS.map((ext) => `.devloops${ext}`));
export const piDefaultsPaths = [".pi/dev-loop/defaults.yaml", ".pi/dev-loop/defaults.yml", ".pi/dev-loop/defaults.json"];
export const PROPORTIONALITY_PATHS = new Set([...DEVLOOPS_CONFIG_PATHS, ...piDefaultsPaths]);
export const isConfigSource = (name: string | null) => name === GATE_CONFIG_PATH || PROPORTIONALITY_PATHS.has(name ?? "");
