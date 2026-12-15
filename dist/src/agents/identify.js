export function isRecord(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}
export function identifyAgent(payload) {
    if (!isRecord(payload))
        return 'unknown';
    const event = payload['hook_event_name'];
    if (typeof event !== 'string') {
        // Copilot's own hook files use camelCase fields and no event name.
        return typeof payload['sessionId'] === 'string' && ('toolName' in payload || 'prompt' in payload) ? 'copilot' : 'unknown';
    }
    const transcript = payload['transcript_path'];
    // Codex copies Claude Code's field names, but adds turn_id and names its transcripts rollout-*.jsonl (or sends none).
    if (typeof payload['turn_id'] === 'string' &&
        (typeof transcript !== 'string' || /(^|[\\/])rollout-[^\\/]*\.jsonl$/.test(transcript))) {
        return 'codex';
    }
    // Claude Code always sends a transcript path, and a tool that returned nothing simply has no tool_response. Copilot running a
    // project's Claude Code hooks sends no transcript path, but a timestamp, and puts the output in tool_result.
    if (!('tool_response' in payload) && typeof transcript !== 'string') {
        if (typeof payload['timestamp'] === 'string' || (isRecord(payload['tool_result']) && 'text_result_for_llm' in payload['tool_result'])) {
            return 'copilot';
        }
        if (event === 'PostToolUse')
            return 'unknown';
    }
    return 'claude';
}
