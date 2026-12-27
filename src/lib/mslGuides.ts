import {
  META_STRATEGY_MSL_KNOWLEDGE, MSL_SYNTAX_CORE_KNOWLEDGE, MSL_RAW_PRIMITIVES_KNOWLEDGE, MSL_MODEL_NAMESPACES_KNOWLEDGE, FF_FEED_KNOWLEDGE, SCRIPT_PANEL_KNOWLEDGE, INDICATOR_STUDIO_KNOWLEDGE,
  QUOTE_FLOW_KNOWLEDGE, AI_TRADER_KNOWLEDGE, BRAIN_TRADER_KNOWLEDGE,
} from '@/lib/copilotKnowledge'

/** the MSL reference by topic, the same text the Copilot works from */
export const MSL_GUIDES: Record<string, { about: string; text: string }> = {
  syntax: { about: 'statements, series, worked examples, common errors', text: MSL_SYNTAX_CORE_KNOWLEDGE },
  strategy: { about: 'how a saved script strategy trades, sources, confidence, expiry', text: META_STRATEGY_MSL_KNOWLEDGE },
  primitives: { about: 'raw reads: ohlc, ticks, footprint, renko, sessions', text: MSL_RAW_PRIMITIVES_KNOWLEDGE },
  models: { about: 'statistical, SMC and structure namespaces', text: MSL_MODEL_NAMESPACES_KNOWLEDGE },
  quotes: { about: 'bid / ask, spread, who moved the price, crowd reads', text: QUOTE_FLOW_KNOWLEDGE },
  feeds: { about: 'Forex Factory and Myfxbook reads', text: FF_FEED_KNOWLEDGE },
  indicators: { about: 'plot.* chart indicators', text: INDICATOR_STUDIO_KNOWLEDGE },
  panels: { about: 'panel.* dock panels', text: SCRIPT_PANEL_KNOWLEDGE },
  traders: { about: 'AI Trader and Brain Trader', text: `${AI_TRADER_KNOWLEDGE}\n\n${BRAIN_TRADER_KNOWLEDGE}` },
}
export function mslGuide(topic: string): Record<string, unknown> {
  const g = MSL_GUIDES[topic.trim().toLowerCase()]
  return g ? { ok: true, topic, guide: g.text, otherTopics: Object.keys(MSL_GUIDES).filter((k) => k !== topic) } : { ok: false, error: `unknown topic "${topic}"`, topics: Object.keys(MSL_GUIDES) }
}
