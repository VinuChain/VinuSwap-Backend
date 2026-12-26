// What the owner-actions specs share: which environment variables the scripts read, and how to load a script afresh.
import * as path from 'path'

export const OA = path.resolve(__dirname, '..', '..', 'scripts', 'owner-actions')
/** Every variable the scripts read, plus the fake chain's. */
export const OA_ENV = ['PILOT_INTENT', 'PILOT_POOLS', 'PILOT_HOLDER', 'HOLDER', 'TARGET_SAFE', 'EXPECT_OWNERS', 'EXPECT_THRESHOLD', 'PILOT_TD2_UNREFERENCED', 'PILOT_EXPECT', 'PILOT_ROUTING_ONLY', 'PILOT_ACTIVATE', 'OA_FAKE_CHAIN']

/** Loads `script` from `dir` as if for the first time: the scripts read the environment when they load. */
export function freshRequire(script: string, dir = OA) {
    forget(dir)
    return require(path.join(dir, script))
}
export function forget(dir = OA) {
    for (const k of Object.keys(require.cache)) if (k.startsWith(dir)) delete require.cache[k]
}
/** Clears OA_ENV and returns a function that puts it back. */
export function clearEnv() {
    const saved = OA_ENV.map(k => [k, process.env[k]] as const)
    OA_ENV.forEach(k => delete process.env[k])
    return () => saved.forEach(([k, v]) => { if (v === undefined) delete process.env[k]; else process.env[k] = v })
}
