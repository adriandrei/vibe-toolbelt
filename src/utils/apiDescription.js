/**
 * True when text (or its first part) looks like an API description the API
 * Tester can import: OpenAPI, Swagger, or a Postman collection or environment.
 * A quick look, without parsing: shared by Smart Paste, Smart Drop and the
 * "Send to…" menu. utils/apiImport.js does the reading.
 */
export function looksLikeApiDescription(source) {
    const head = source.slice(0, 64 * 1024)
    if (/^\s*\{/.test(head)) {
        return /"(?:openapi"\s*:\s*"3\.|swagger"\s*:\s*"2\.)/.test(head)
            || /"schema"\s*:\s*"https:\/\/schema\.(?:get)?postman\.com\/(?:json\/)?collection\//.test(head)
            || /"_postman_variable_scope"/.test(source.slice(-2048))
    }
    return /^(?:openapi\s*:\s*['"]?3\.|swagger\s*:\s*['"]?2\.)/m.test(head)
}
