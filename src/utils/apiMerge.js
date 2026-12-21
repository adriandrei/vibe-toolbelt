// Adds what utils/apiImport.js read from an API description to the API
// Tester's saved requests and environments.

/**
 * Adds imported variables to the environments: a new environment named after
 * the API, or the one that has that name already, whose values are kept (they
 * may hold the user's tokens) unless they're empty.
 * Returns { envs, id }: the new list, and the environment to select.
 */
export function mergeEnvironment(envs, name, variables, newId) {
    const existing = envs.find(env => env.name === name)
    if (!existing) {
        const id = `env-${newId()}`
        return { envs: [...envs, { id, name, vars: variables.map(v => ({ id: newId(), ...v })) }], id }
    }
    const incoming = new Map(variables.map(v => [v.key, v.value]))
    const vars = existing.vars.map(v => (v.value === '' && incoming.get(v.key.trim()) ? { ...v, value: incoming.get(v.key.trim()) } : v))
    const known = new Set(existing.vars.map(v => v.key.trim()))
    vars.push(...variables.filter(v => !known.has(v.key)).map(v => ({ id: newId(), ...v })))
    return { envs: envs.map(env => (env === existing ? { ...env, vars } : env)), id: existing.id }
}

/** Adds imported requests to the saved ones; `replace` drops the group's earlier import. */
export function mergeRequests(saved, group, requests, { replace, newId, now = Date.now() }) {
    const kept = replace ? saved.filter(item => item?.group !== group) : saved
    return [...kept, ...requests.map(({ name, folder, request }) => ({ id: `c-${newId()}`, name, group, ...(folder ? { folder } : {}), at: now, request }))]
}
