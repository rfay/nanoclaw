import { readEnvFile } from '../../env.js';
import { log } from '../../log.js';

const DISCORD_API = 'https://discord.com/api/v10';
// Discord message length cap; split longer content into chunks.
const MAX_CHARS = 1900;

function getConfig(): { token: string; channelId: string } | null {
  const env = readEnvFile(['DISCORD_BOT_TOKEN', 'BUILDKITE_DISCORD_CHANNEL_ID']);
  const token = process.env.DISCORD_BOT_TOKEN ?? env.DISCORD_BOT_TOKEN;
  const channelId = process.env.BUILDKITE_DISCORD_CHANNEL_ID ?? env.BUILDKITE_DISCORD_CHANNEL_ID;
  if (!token || !channelId) return null;
  return { token, channelId };
}

async function postChunk(token: string, channelId: string, content: string): Promise<void> {
  const res = await fetch(`${DISCORD_API}/channels/${channelId}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bot ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ content: `\`\`\`\n${content}\n\`\`\`` }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Discord API ${res.status}: ${body}`);
  }
}

export async function postReportToDiscord(report: string, label: string): Promise<void> {
  const config = getConfig();
  if (!config) {
    log.debug('[buildkite] Discord posting skipped — BUILDKITE_DISCORD_CHANNEL_ID not set');
    return;
  }
  const { token, channelId } = config;

  // Split into chunks that fit inside a Discord code block (2000 char limit,
  // minus 8 for the backtick fence).
  const lines = report.split('\n');
  const chunks: string[] = [];
  let current = '';
  for (const line of lines) {
    if (current.length + line.length + 1 > MAX_CHARS) {
      chunks.push(current);
      current = line;
    } else {
      current = current ? `${current}\n${line}` : line;
    }
  }
  if (current) chunks.push(current);

  try {
    for (const chunk of chunks) {
      await postChunk(token, channelId, chunk);
    }
    log.info('[buildkite] Report posted to Discord', { label, chunks: chunks.length, channelId });
  } catch (err) {
    log.error('[buildkite] Failed to post report to Discord', { err });
  }
}
