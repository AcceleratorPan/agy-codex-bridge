// Follow the relay's trajectory until it needs a parent action or has a report.
export async function collect(step, args = {}) {
  let text = await step('codex_turn', args)
  while (/^(MIRROR|RESULT|FAILED|RUNNING|PROGRESS)\b/.test(text)) {
    const mirror = /^MIRROR (\w+)\n(.+)$/.exec(text)
    text = mirror ? await step(mirror[1], JSON.parse(mirror[2])) : await step('codex_turn', {})
  }
  return text
}
