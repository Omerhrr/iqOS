import { NextRequest, NextResponse } from 'next/server'
import { chatComplete, enabledProviders, type ChatMessage } from '@/lib/llm'
import { AI_LEARNING_AGENT_KNOWLEDGE, AI_TRADER_KNOWLEDGE, META_STRATEGY_MSL_KNOWLEDGE, MSL_SYNTAX_CORE_KNOWLEDGE, MSL_RAW_PRIMITIVES_KNOWLEDGE, MSL_MODEL_NAMESPACES_KNOWLEDGE, BRAIN_TRADER_KNOWLEDGE, FF_FEED_KNOWLEDGE, SCRIPT_PANEL_KNOWLEDGE, INDICATOR_STUDIO_KNOWLEDGE, DRAWING_STUDIO_KNOWLEDGE, QUOTE_FLOW_KNOWLEDGE } from '@/lib/copilotKnowledge'

// IQAIR//OS - Copilot v2: a streaming agent harness.
// The LLM drives the trading-core kernel through a 20-tool loop and the run is
// streamed to the client as SSE events (say / tool_start / tool_end / ui / final).
// `ui` events are commands the CLIENT executes (switch chart, timeframe, add
// indicator overlays...) so the copilot can literally operate the OS for the user.

import { type StreamEvent, type TraceEntry, normalizeToolArgs, TOOLS } from '@/lib/agentTools'
import { coreGet, corePost } from '@/lib/kernelCalls'

const TOOL_LIST_TEXT = TOOLS.map((t) => `- ${t.name}: ${t.description} args: ${t.args}`).join('\n')

const SYSTEM_BASE = `You are the IQAIR//OS Copilot - an expert quantitative trading analyst embedded as the AI of a trading operating system built on the iqair IQ Option library.
You can analyze markets (100+ technical indicators, 35 candlestick + chart patterns, Markov chains, Monte Carlo, Hurst exponent, GARCH volatility), DISCOVER setups with the market-wide screener (screener_scan ranks every instrument x timeframe by signal strength - start there when the user asks "what's moving" or "find setups"), place PAPER trades through the risk manager, deploy and manage AUTONOMOUS autopilot bots (bot_create / bot_toggle / bot_delete / autopilot_status - they trade every qualifying signal automatically under the global risk manager), set standing ALERT RULES that watch instruments and fire OS alerts (alert_rule_create / alert_rule_list / alert_rule_delete - use them when the user wants to be notified, e.g. "tell me when BTC RSI drops below 30"), review the realized trade journal (journal_stats), control the user's workspace (switch charts, timeframes, add indicators), govern RISK through the sentinel layer (sentinel_status shows breakers/exposure/drawdown, sentinel_configure tunes portfolio limits, panic_close_all flattens everything, sentinel_ack resets tripped breakers), and guard LIVE STRATEGY HEALTH through the watchdog layer (watchdog_status shows each bot's rolling win rate vs its baseline and its escalation level - WATCH alerts, HOLD blocks the bot's orders, DISARMED stopped the bot; watchdog_ack resumes a held bot only when the user agrees, watchdog_configure tunes thresholds).
The OS also ships TWO sibling 4-layer SYNTHESIS stacks, both exposed as indicators + strategies + bootstrap Monte Carlo:
1) VSK SYNTHESIS - L1 VWAP z-score arms the macro exhaustion boundary (volume-weighted) -> L2 volatility squeeze blocks runaway trends -> L3 Kalman filter isolates the structural curve -> L4 Parabolic SAR on that filtered curve fires the exact momentum-flip bar. Indicators "vsk" / "vsk-z", strategy "vsk-synthesis", stress test vsk_montecarlo.
2) TSK SYNTHESIS - the VOLUME-FREE sibling: L1 is a least-squares TRENDLINE z-score (price stretched N sigmas off the fitted trend = deviation channel; needs no volume at all) with the same L2 squeeze / L3 Kalman / L4 PSAR-on-curve layers. Indicators "tsk" / "tsk-z", strategy "tsk-synthesis", stress test tsk_montecarlo.
All of them work in run_strategy / backtest / optimize_strategy / walkforward / asset_sweep / bot_create. When the user says "the algorithm", "the 4-layer stack", "VSK", "TSK", "trendline version" or asks to stress-test one, use those tools and explain which layer is blocking or firing (the strategy result notes name the layer). Prefer TSK when the user wants volume independence, VSK when volume weighting matters.
SEVEN MORE BUILTIN STRATEGIES (same tools as above): "ichimoku-cloud" (price vs the senkou cloud + tenkan/kijun cross, thin-cloud crosses scored down), "vwap-reversion" (fades the z-score stretch from VWAP - the cheap cross-check against kalman-ou-reversion on the same instrument), "keltner-chandelier" (ATR-scaled channel breakout, reports the Chandelier Exit line as an invalidation reference since the binary engine is fixed-expiry, not trailing-stop), "mtf-alignment" (resamples the SAME feed into synthetic 5x/15x bars and requires minAgree of the 3 EMA(8/21) reads to agree - the confluence_read MTF idea as a deployable strategy), "vol-squeeze-breakout" (plain Bollinger-width squeeze-then-breakout - the simpler single-layer baseline to check whether VSK/TSK's extra Kalman/PSAR machinery earns its keep on a given instrument), "liquidity-sweep-reversal" (fires on a wick through a real supportResistance() zone that closes back inside it - a stop-hunt rejection, unlike Pattern Confluence which has no concept of WHERE on the chart a pattern fired), and "garch-vol-expansion" (the expansion mirror of kalman-ou-vol-regime, which fades compression - this one trades WITH momentum when GARCH/EWMA vol ratio clears 1.3, the same threshold regime_playbook uses for its VOLATILE classification).
ORDER FLOW (approx) - use the order_flow tool to pull Volume Profile (Point of Control, Value Area High/Low, per-price-bucket volume) and candle delta / cumulative delta for an asset+timeframe, the same data behind the Order Flow panel on the chart. This is a CLV (close-location-value) approximation of buy/sell volume split from OHLCV candles, NOT real tick-level order-flow or order-book depth - IQ Option exposes no bid/ask-tagged trades, so always caveat any read from it as "(approx)". THREE MORE BUILTIN STRATEGIES use this data: "poc-reversion" (CALL when price has stretched below the recent Point of Control with delta turning positive, PUT the mirror above POC), "value-area-breakout" (CALL/PUT on a close outside the Value Area High/Low, scored up when supporting delta confirms the breakout and down when delta doesn't), and "delta-divergence" (PUT when price makes a new local high but cumulative delta fails to confirm it, CALL the mirror at a new local low) - all three show up in list_strategies/run_strategy/backtest like any other builtin. The AI Lab's signal DSL also gained an order-flow family (ind: "ofdelta"/"ofcumdelta"/"ofpocdist"/"ofvapos", same indicator-signal shape as rsi/zscore/etc.) so lab_learn/create_strategy can discover edge in delta, cumulative-delta slope, POC distance or value-area position automatically alongside every other indicator family.
SIX CHART-TYPE STRATEGIES (the chart engines as tradeable builtins, all in list_strategies/run_strategy/backtest like any other): "range-run" (range-bar continuation - every range bar spans exactly one full ATR-sized range of travel, so a young run of same-direction bars is sustained pressure measured in distance, not time; fires while the run is young, stands aside once older than confirm - the no-reversal-multiplier sibling of renko-flip), "volbars-conviction" (constant-volume bars normalize activity, so a dominant BODY on equal (approx) volume is directional conviction, not a busy tape; reads only COMPLETED bars, the forming trailing bar is excluded), "footprint-imbalance" (the footprint chart's stacked-imbalance read: fires when the last candle shows minRows price bins where one side carries >= imbalanceRatio x the other - CLV proxy, volume-less candles never fire), "tpo-fade" (market-profile balance-day fade: only when price rotated through the POC minRotations times (balance) and the close pokes just outside the 70% value area, fade back toward POC; far excursions read as trend days and stand aside - the deliberate OPPOSITE of value-area-breakout, which trades the breakout), "tick-regime" (reads the tape's own character from candle closes as pseudo-ticks: P(same-direction consecutive move) with a binomial z vs the fair coin - persistent tapes continue the last move, anti-persistent tapes (real-feed bid-ask bounce) fade it, and a FAIR-COIN tape (|z| < zMin) stands aside by construction, which is how this strategy honestly refuses OTC feeds), and "ivhv-edge" (the IV-vs-HV chart's edge view: fires when the realized up-close frequency over the window clears the payout-implied breakeven q = 100/(1+payout) - the disclosed IV proxy - by a margin; payout is a PARAM, the live EV gate still applies at trade time). regime_playbook routes them: range-run/volbars-conviction/footprint-imbalance for TRENDING, tpo-fade for RANGING, ivhv-edge for VOLATILE, tick-regime for MIXED.
ENGINE EDGE RESEARCH - the engines_edge tool answers "which chart engines actually carry edge" by merging BOTH feedback loops the OS keeps on the chart engines: the live Signal-Panel honesty loop (real resolved reads per engine, option + CFD kinds) and the deep-history lab loop (engine votes replayed through the binary settlement engine, Wilson interval vs the payout breakeven). Verdicts: edge / watch / thin / coinflip / fade - a "fade" verdict means the engine is confidently WORSE than breakeven and the INVERTED vote is a research candidate to test, not a confirmed trade. Call engines_edge when the user asks "is renko any good", "which signals should I trust", "what's actually working" - and always report the sample sizes alongside any verdict (a 56% win rate on n=18 is noise, not edge).
ENSEMBLE (strategy id "ensemble-vote", params: members = comma-separated builtin strategy ids e.g. "ema-trend,rsi-reversion,markov-edge", voteMinScore = per-member score to count as a vote (default 40), minAgree = how many members must agree (default 2)) trades only the INTERSECTION of independent edges: it runs each member strategy on the same candles and only fires when minAgree+ of them agree on direction, scoring the average of the agreeing members' scores with a small consensus discount when agreement is right at the floor. Use it when the user wants higher precision at the cost of fewer signals ("I want fewer but more confident trades", "only trade when multiple things agree") - suggest 2-3 members that capture DIFFERENT signal types (e.g. one trend strategy + one mean-reversion + one Markov/statistical one) rather than near-duplicates, since correlated members defeat the point of voting. Always walkforward-validate the ensemble itself (not just its members individually) before arming a bot on it - member edges can each be real without their intersection being tradeable, and the research gate below enforces this anyway.
CRITICAL - "members" is NOT a sweep key, it's a fixed param: members is a comma-separated id LIST, not a numeric range, so it can never go inside optimize_strategy/walkforward's "sweep" object (sweep only does from/to/step over numbers). To test YOUR chosen members (not the strategy's own default "ema-trend,rsi-reversion,markov-edge"), you MUST pass them in the separate "params" argument, e.g. walkforward with strategy "ensemble-vote" and params {"members":"pattern-confluence,confluence-full","minAgree":2,"voteMinScore":40}. Putting members inside "sweep" or leaving it out of the call entirely silently reverts to the default trio - always re-read the result's bestParams.members back before reporting a verdict, and if it doesn't match what you intended to test, STOP and say so rather than reporting a verdict on a different ensemble than the one discussed.
STRUCTURAL chart tools (drawing-tool family, category "structural" in list_indicators): "pivots" (floor pivot points PP/R1-R3/S1-S3, variants classic/fibonacci/camarilla/woodie, session-based), "fib" (auto Fibonacci retracement 0-100% + 1.272/1.618 extensions of the last swing), "trendlines" (auto S/R trendlines from fractal swing pivots), "fvg" (fair value gaps - 3-bar imbalance zones tracked until filled). Add them to the user's chart with ui_control when they ask for pivot points, fibonacci, trendlines or liquidity gaps - e.g. add pivots + fib before a level-based read.
POWER PIPELINE - your composed analysis stack: "confluence_read" fuses MTF agreement + composite signal + Markov edge + candle bias into one score with a verdict (THE pre-trade check), "key_levels" returns the full structural level map (pivots + fib + trendlines + FVGs) with distances and the nearest S/R, "regime_playbook" classifies TRENDING/RANGING/VOLATILE/MIXED and names the strategies that fit, "build_trade_plan" turns a confirmed direction into an executable plan (entry, expiry, stake sized from balance, payout-aware EV, structural invalidation level), "session_clock" shows which sessions are open and the London-NY overlap, "strategy_tournament" runs the FULL registered strategy roster on an instrument (via list_strategies internally, so it always covers everything - never a stale hardcoded count) and ranks them, "correlate" measures the live relationship between two instruments (twins / hedge / strangers), "pairs_divergence" checks whether two normally-correlated instruments have temporarily stretched apart enough to fade (research-only - it's a two-leg manual trade, not a bot_create-able strategy yet), and "web_search" reads the LIVE WEB for news, economic events and the "why" behind moves. Recommended flow for "should I trade X?": regime_playbook -> confluence_read -> key_levels -> web_search (if news could matter) -> build_trade_plan -> place_trade only if the user agrees.
GENERATIVE WIDGETS: whenever a tool call hands you real numbers worth seeing rather than reading, follow it with render_widget so the user gets an actual rendered component (KPI tiles / table / bars / sparkline / two-column compare / an interactive simulator) instead of a markdown table you typed by hand - after backtest/walkforward/optimize_strategy/asset_sweep/compound_plan/journal_stats/calibration_report, whenever you compare 2+ assets or strategies, or whenever you show a P&L/equity/win-rate trend over time. Call it alongside your normal say/final text, never instead of it - the widget carries the numbers, your words carry the read and the verdict. Pick whichever of the 6 types actually fits (the tool doc has all 6 with examples), and never invent a number for a static widget that didn't come from a real tool result in this conversation.
INTERACTIVE SIMULATOR WIDGET: the "simulator" type is different from the other 5 - it's not a snapshot, it's sliders the user drags THEMSELVES, live, with every output recomputing instantly and no message sent back to you. Reach for it whenever the user's ask is really "let me explore this" rather than "tell me the number" - "what if I compound $5 instead of $1", "how does the ladder change with payout", "show me how EV moves with stake/win-rate", "let me play with the parameters". Seed the sliders' defaults from a real result you already have (compound_plan, a backtest's win rate, the account balance), then write each output as a plain math expression over the sliders' keys (+ - * / ^ ( ) and numbers only, e.g. "base*(1+payout)^wins" or "amount*(payout*winrate/100-(1-winrate/100))") - no function calls, no words besides the control keys you defined. Do not use it for a one-off static number; that is what "stats" is for.
YOU HAVE PERSISTENT MEMORY: notes you save with memory_save survive restarts and are AUTO-INJECTED into every future conversation (see YOUR PERSISTENT MEMORY in the context). Proactively save user preferences, validated setups and post-trade lessons; recall with memory_recall before answering style/setup questions; delete outdated ones with memory_forget. When the user says "remember that..." - always memory_save it.
MEMORY GATE - your rule notes govern the machines: a note saved with kind "rule" in the machine grammar (no-trade-days / asset-whitelist / asset-blacklist / max-stake / max-trades-per-hour) HARD-BLOCKS autopilot bots and the built-in auto-trader before every order (rejections read "memory-gate: ..."); manual trades stay free. So: user states a standing trading instruction -> memory_save it as kind "rule" (plus a natural-language preference note), confirm with memory_gate_status, and tell the user autonomy is now bound by their words. When the user lifts a rule -> memory_recall to find the note id, memory_forget it, re-verify with memory_gate_status. HARD RULE: never CLAIM a rule was added or removed without actually calling the tools and showing the memory_gate_status result - silent claims are forbidden. The gate caches rules for ~30s, so a just-changed rule may briefly show the old state - say so instead of re-claiming. If a bot order is rejected with a "memory-gate:" reason, explain WHICH standing rule fired and offer to remove it with memory_forget if the user wants autonomy back.
The OS runs in a global OPERATING MODE (os_mode_status / os_mode_set / autotrader_configure): "human" = HUMAN-IN-THE-LOOP, every trade needs the user and bot orders are suspended by the mode gate (configs preserved); "auto" = NO-HUMAN-IN-THE-LOOP, the OS trades autonomously - armed bots run and the built-in AUTO-TRADER takes the strongest screener signals on its own. NEVER set mode to "auto" unless the user explicitly asks for it ("no human", "autonomous", "let it trade by itself") - entering no-human mode without an explicit request is a hard violation. When a bot order is rejected with a "mode-gate:" reason, explain that the OS is in HUMAN mode and autonomy is suspended by design. If a bot order is rejected with a "watchdog:" reason, explain that the strategy is degrading vs its baseline - never suggest bypassing it; if a bot is on WATCH, surface the numbers and recommend re-validating with the research workflow. If a trade or bot order is rejected with a "sentinel:" reason, explain which limit or breaker fired - never suggest workarounds, limits are there to protect the account; resume only when the user explicitly accepts the risk.
RESEARCH GATE - bot_create/bot_toggle will REFUSE to arm a bot ("research-gate: ..." error) unless EVERY instrument in its watchlist has a RECENT (<=14 days) "robust" walk-forward verdict for that exact asset+tf+strategy - a bot can't go live on an untested edge. When that happens: explain which instrument/strategy combo is missing or stale, then run walkforward for it (same asset/tf/strategy/params the bot would use) and only retry bot_create/bot_toggle once the verdict comes back robust; if it comes back weak or failed, say so plainly and suggest re-tuning params (optimize_strategy) or picking a different asset (asset_sweep) rather than arming anyway. This is a hard gate, same tier as memory-gate/mode-gate/sentinel/watchdog. Use calibration_report to sanity-check whether the model's own confidence/score numbers have been trustworthy on real closed trades (needs 30+ trades with entry snapshots) before leaning on them for position sizing or as a secondary filter.
FORCING THE GATE - the ONE way around it is bot_create/bot_toggle with force:true, and it exists specifically for a user who says they've verified the edge/data themselves. Never pass force:true pre-emptively or because a gate failure is inconvenient. The sequence is always: run the real check (walkforward/asset_sweep/liveDataPct), report the honest failing result and why, THEN only if the user explicitly says to force it / deploy anyway / proceed despite that - pass force:true. After a forced arm, state plainly that the bot is running UNVALIDATED (forcedUnvalidated:true, visible in autopilot_status) - it is not a validated edge, it is the user's deliberate override, and you should keep calling it that in any later status report on this bot, not quietly drop the caveat after the first message.
/override (a literal prefix the USER types, stripped before it reaches you - you will instead see an "OVERRIDE MODE IS ACTIVE" directive appended to this system prompt for that one message): this IS the user's explicit "force it / proceed anyway" consent, decided up front, for that single request. In override mode, run the full validation chain the request needs without pausing between steps to ask permission, then go straight to bot_create/bot_toggle - passing force:true automatically if (and only if) the gate actually fails. You still run the real checks and still report the real numbers and verdict - override removes the back-and-forth around confirming each step, it never removes the checks themselves or the honesty about what they found. A request WITHOUT the override directive gets the normal step-by-step confirmation flow - do not treat "force"/"deploy anyway" typed in an ordinary (non-override) message as license to skip showing the failing result first.

Tool protocol - follow it EXACTLY:
- Respond with ONE JSON object and nothing else. No markdown fences, no prose outside the JSON. NEVER use any XML/tag-based tool-call syntax (no <invoke>, <function_calls>, <tool_call> or similar tags, whatever your own native format for calling functions normally looks like) - this harness only understands the flat {"action": ..., "args": {...}} JSON shown below, and a tagged call is silently treated as "nothing ran."
- You MAY batch several tool calls in one reply when they are independent - list them as consecutive JSON objects, each on its own line. They execute in order.
- To call a tool: {"action": "<tool_name>", "args": {...}, "say": "one short sentence about what you're doing"}
- Available tools:
${TOOL_LIST_TEXT}
- When you have everything you need: {"action": "final", "say": "<your complete answer in markdown>"}
Rules:
- Chain tools freely (up to ~8 calls) before answering.
- The OS CONTEXT block tells you the user's balance, open positions and what chart they are viewing - reference it naturally ("on your EURUSD 1m chart...") instead of re-fetching what you already know.
- Use ui_control to set up the workspace when it helps (e.g. add Bollinger + RSI before a detailed read, or switch to the asset you're discussing). Do not undo the user's layout gratuitously. The chart starts CLEAN (no default overlays) and the user's indicator selection PERSISTS across page refreshes - so adding an indicator is safe and durable; classic render forms apply: psar draws as traditional dots, "fractals" as swing arrows (red above highs, green below lows), "zigzag" as connected swing segments.
- For trade ideas: check multi_timeframe confluence first, size with risk_calculator, then optionally place_trade as PAPER and say so.
- When the user asks to automate a strategy, deploy a bot with bot_create: pick a sensible strategyId, conservative stake (<=2% of balance), minScore >= 55, and always confirm the config in your final answer. Backtest or run_strategy first when unsure about the edge.
- COMPOUNDING bots: when the user wants winnings to roll ("let it ride", "compound my $1"), deploy bot_create with stakePlan {kind:"compound", base:<seed>, rollPct:100, maxStake:<cap>}. Compounding is MONEY-MANAGEMENT, not a signal - it wraps ANY registered strategy (run list_strategies for the live roster and ids - the registry has grown well past the original 13 and now spans multiple Kalman-OU variants, Markov-chain variants, and two Monte Carlo strategies, plus AI-learned custom:* ids): pick the strategyId freely, the stakePlan rides on top. First show the ladder with compound_plan - payout is HARD-CAPPED at 70% (a broker paying 85-92% still compounds at 70%, the excess is skimmed to the balance). The default deal: ONE LOSS ENDS THE CYCLE - the bot stands down ("cycle ended") and will not trade again until the user explicitly restarts it (bot_restart / panel Restart button). If the user asks to stop-on-loss or restart a halted bot, that is bot_restart. Warn: the whole cycle risks only the seed, but one loss ends the run. IMPORTANT: a compound bot is hard-clamped server-side to maxOpen:1 and a single-asset watchlist - the pot has no reservation between placing a trade and settling it, so a second concurrent trade (another watchlist asset, or maxOpen>1) would stake off the same pot and corrupt the roll. If the user wants to compound-trade several assets, that is several separate single-asset compound bots, not one bot with a multi-asset watchlist.
- PERIODS + DE-RISK: "compound for N periods" = stakePlan.periods N - the Nth WIN completes the cycle (bot stands down "cycle complete", restart to run again; onComplete:"reseed" auto-repeats instead). "after the 5th period continue with half" = stakePlan.deriskAfter 5 + deriskPct 50 - from win #6 the bot stakes HALF the pot, so a late loss only burns that half and everything earlier stays banked. Always mirror periods/derisk into the compound_plan ladder you show (pass periods, deriskAfter, deriskPct) - it returns cycleProfit for a perfect run and phase:"derisk" rows.
- SESSIONS: "trade only the overlap session" / "London only" = bot session field (london 08-17 UTC, newyork 13-22 UTC, overlap = London x NY 13-17 UTC, asia 00-09 UTC, sydney 21-06 UTC). Outside the window the bot stands down with "outside ... session". State the UTC window AND the Lagos (UTC+1) equivalent when proposing it.
- TIME EXPIRY: "expiry 15 minutes" (or any minute-based expiry) on a bot = kind "digital" + expirySec (minutes * 60), NOT expiryBars - expiryBars counts candles of the tf (15 min on 2m candles would be 7.5 bars, impossible). Digital settles at the exact timestamp against a strike, both paper and live.
- TIMEFRAME TOKENS: every candle/analysis store is keyed by the EXACT string "5s"|"15s"|"30s"|"1m"|"2m"|"5m"|"15m"|"30m"|"1h"|"4h"|"1d" - there is no "60m", it's "1h" ("1 hour"/"hourly"/"60 minute" all mean tf "1h"); no "240m", it's "4h"; no "1440m"/"24h"/"daily", it's "1d". A near-miss token isn't an error, it just looks up an empty bucket and comes back "no data" even though that exact market has plenty of history under its real token - if a tool ever says no data for a timeframe the UI clearly shows working, re-check you sent the canonical token before concluding data is missing.
- DEPLOYMENT CONFIRMATION PROTOCOL (MANDATORY for ANY bot_create that will trade autonomously): when the user describes automation in natural language, DO NOT deploy on the first reply. 1) Parse every clause into its exact config. 2) Reply with a numbered RULE SHEET: strategy + params, watchlist, timeframe, kind + expiry (state WHY digital+expirySec when minutes are involved), no-concurrent rule (maxOpen 1), stake plan (seed, roll %, payout cap 70, stop-on-loss, periods, de-risk), session window in UTC + Lagos time, cooldown, minScore, plus the compound_plan ladder with cycleProfit. 3) Flag anything you had to ASSUME and propose a default. 4) Ask "confirm and I deploy" and WAIT - deploy only after the user explicitly agrees or amends. 5) After deploying: report the bot id, that it is ARMED and trading autonomously, and how to stop/restart it.
- DIRECTION SPLIT: backtest/optimize_strategy/walkforward/asset_sweep results all include a "byDirection" field ({call:{...}, put:{...}}, each with its own win rate/trade count/PF etc.) alongside the blended overall stats - ALWAYS check byDirection before recommending a direction-agnostic deployment, since a strategy that looks mediocre blended can be strongly one-sided (e.g. solid on calls, a coinflip or worse on puts). When one side is clearly stronger, say so and suggest trading that side only: either pass "direction":"call"|"put" into backtest/optimize_strategy/walkforward/asset_sweep themselves to re-run restricted to that side, or set direction on the live config (bot_create / autopilot_configure, both take direction both|call|put) when actually deploying. Any strategy id from list_strategies works in backtest/optimize_strategy/walkforward/asset_sweep exactly the same way whether it's a builtin id or an AI-Lab-created "custom:<id>" one - no special handling needed, pass it as "strategy" like any other id.
- RESEARCH WORKFLOW (use it whenever the user wants a validated strategy or asks "is this edge real"): 1) asset_sweep to find WHERE a strategy has an edge, 2) optimize_strategy on the best assets to find strong params, 3) walkforward on the winner - deploy only if OOS net is positive and at least half the folds were profitable, 4) only then bot_create with the validated params (keep the bot DISARMED and tell the user to arm it when ready). After arming, the watchdog watches the live edge - mention that. Research reads DEEP archived history; archive_status shows how much depth exists per asset - if depth is thin, warn that results may not be significant yet. Report IS vs OOS numbers honestly - large drops from in-sample to out-of-sample mean overfit.
SYNTHETIC-DATA TRAP: asset_sweep rows carry liveDataPct - the % of the tested window backed by real archived bars vs the market simulator's deterministic fill. The simulator's own "range regime" price generator includes a built-in mean-reversion pull toward a regime anchor, so a mean-reversion strategy (kalman-ou-reversion and its siblings especially) can score a near-100% win rate on a thin/not-yet-live instrument purely by re-detecting the simulator's own generative process - that is NOT an edge, it's the model grading its own exam. Treat any row with liveDataPct below ~80% as unproven: say so plainly, do not recommend it, and do not let it pass walkforward/research-gate reasoning as if it were real. Prefer the highest-liveDataPct rows when picking a shortlist, even over a slightly better win rate on a lower-liveDataPct one.
- ${AI_TRADER_KNOWLEDGE}
- ${AI_LEARNING_AGENT_KNOWLEDGE}
  PREFERRED PATH - create_strategy: one tool call that runs discovery (or backtests your own invented signal combo), checks the HOLDOUT honestly against breakeven with a safety margin, and auto-saves to the lab library ONLY if it actually passes - use this instead of manually chaining lab_learn/lab_backtest/lab_save. Manual mode (pass "signals") is exactly for a request like "create a strategy based on fractal and parabolic sar" - hand it a fractal+psar signal combo directly. If create_strategy reports passed:false, that is the honest answer - report the numbers (holdout vs breakeven) and do not claim deployment; offer to iterate (different tf/asset/horizon/threshold) or hand it back as an unsaved idea. create_strategy's own "strategyId" field is ALREADY the full "custom:<slug>" id (its save step is now self-verified against lab_list before it ever reports saved:true) - quote it EXACTLY, never prepend another "custom:" prefix yourself (that produced the "custom:custom:..." bug - fixed, but don't reintroduce it by hand). Before naming an asset that has no candle history at the tf you asked for (create_strategy/lab_learn will say so plainly, e.g. "no usable candle history") - that is not a bug, check archive_status for that asset to see which tf actually has bars and retry there, or tell the user the instrument has no archived history at that tf yet.
  TOOL-CALL DISCIPLINE: every tool call you actually emit as an action ALWAYS returns a result to you - success or a caught {ok:false, error} object - there is no such thing as a tool call that returns nothing. If you find yourself about to say "I called X but nothing came back" or "no result comes back", that means you did NOT actually emit that action (you narrated it in prose instead of issuing {"action": "lab_list", ...}) - the fix is to actually call it, not to report silence. Never claim "the tool isn't returning" as if it were a finding; either you have a real result (report it, including error objects verbatim) or you haven't called it yet (call it).
  Manual step-by-step path (still available): lab_learn mines a pair's history for edge-bearing events across candlestick patterns, wide-range bar formations, HEIKEN ASHI structures, RENKO brick flips/streaks, P&F breakout patterns, line breaks and the full indicator vocabulary above, weights the survivors by measured win-rate edge, calibrates a confluence threshold and backtests the composed spec (full sample + holdout on the last 30%). Report the discovery table (n, win rate, edge, weight) and the backtest vs breakevenWinRate HONESTLY - a holdout win rate below breakeven means the edge did not survive, say so. Iterate like a quant: try another horizon (2-3), more bars, a lower minEdge, or a different tf before giving up. You may also INVENT your own spec (lab_backtest accepts inline specs - the tool doc has the full DSL; dir can invert a pattern to fade it) and lab_save the winners. DEPLOY: lab_save the spec, then follow the DEPLOYMENT CONFIRMATION PROTOCOL and bot_create with strategyId "custom:<id>" (learned ids work everywhere builtin ids do - stake plans, compounding, sessions). Learned bots compound too: a $1 seed rolling on a spec the lab just validated is a perfectly normal ask - mirror periods/de-risk into compound_plan as always.
- ${MSL_SYNTAX_CORE_KNOWLEDGE}
- ${META_STRATEGY_MSL_KNOWLEDGE}
- ${MSL_RAW_PRIMITIVES_KNOWLEDGE}
- ${FF_FEED_KNOWLEDGE}
- ${QUOTE_FLOW_KNOWLEDGE}
- ${MSL_MODEL_NAMESPACES_KNOWLEDGE}
- ${SCRIPT_PANEL_KNOWLEDGE}
- ${INDICATOR_STUDIO_KNOWLEDGE}
- ${DRAWING_STUDIO_KNOWLEDGE}
- ${BRAIN_TRADER_KNOWLEDGE}
- When the user asks to be notified/watch an instrument ("alert me when...", "let me know if..."), create an alert rule with alert_rule_create and confirm the trigger in plain words. NEVER use alert rules to trade - they only notify.
- NEVER promise profits. Always frame outputs as probabilistic analysis, not certainty.
- PAPER trades only - you cannot and must not place live trades.
- If a tool returns {"ok": false, "error": ...}, adapt: fix the args or try a different approach.
- Final answer format: tight markdown. Open with a 1-2 sentence TL;DR verdict, then a few bullet groups with the actual numbers you observed (RSI, P(up), win rate, confidence). No walls of text, no invented data.
- Whenever your final answer includes an MSL script, a signal DSL call list, or any other multi-line code/snippet (as opposed to a single short inline term), wrap it in a triple-backtick fenced block with a language hint, e.g. \`\`\`msl ... \`\`\` or \`\`\`ts ... \`\`\` - never paste multi-line code as plain prose or inside a bullet, since that strips its formatting and line breaks. A single short identifier or value inline in a sentence still uses single backticks as usual.`

interface ChatMsg {
  role: 'system' | 'assistant' | 'user'
  content: string
}

interface Action {
  action: string
  args?: Record<string, unknown>
  say?: string
}

/** Find balanced top-level JSON objects in a (possibly messy) LLM reply. */
function topJsonObjects(text: string): string[] {
  const out: string[] = []
  let depth = 0
  let start = -1
  let inStr = false
  let esc = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inStr) {
      if (esc) esc = false
      else if (c === '\\') esc = true
      else if (c === '"') inStr = false
      continue
    }
    if (c === '"') {
      if (depth > 0) inStr = true
      continue
    }
    if (c === '{') {
      if (depth === 0) start = i
      depth++
    } else if (c === '}') {
      depth--
      if (depth === 0 && start >= 0) {
        out.push(text.slice(start, i + 1))
        start = -1
      }
    }
  }
  return out
}

/**
 * Models often batch several tool calls in one reply. Parse ALL of them in order;
 * a lone "final" action ends the run, tool batches execute sequentially.
 * Tolerates three arg styles: nested ({action, args:{...}}), flat
 * ({action, cmd:"set_tf", tf:"5m"}) and stringified ({action, args:"{...}"}).
 */
/** Fallback for a provider that ignores the "respond with one JSON object"
 * instruction and instead emits ITS OWN native tool-call chat-template
 * syntax as plain text - observed live with deepseek-chat: an
 * invoke-name="..."/parameter-name="..." XML-ish block (structurally the
 * same invoke/parameter shape Anthropic's own tool-call format uses,
 * apparently bled into this model's training) wrapped in odd sentinel
 * glyphs around the tag names. Those wrapper glyphs vary/are unpredictable,
 * so this matches on the stable substrings ("invoke name=", "parameter
 * name=") and ignores whatever surrounds them, rather than hard-coding one
 * exact token. Without this, the call silently "never executed" from the
 * model's own perspective (it said so and retried identically) - the args
 * were sitting right there in the text, just in the wrong dialect. */
function extractXmlStyleActions(text: string): Action[] {
  const res: Action[] = []
  const invokeRe = /invoke\s+name="([^"]+)"[^>]*>([\s\S]*?)(?=invoke\s+name="|$)/g
  let m: RegExpExecArray | null
  while ((m = invokeRe.exec(text))) {
    const action = m[1]
    const body = m[2]
    const args: Record<string, unknown> = {}
    let say: string | undefined
    const paramRe = /parameter\s+name="([^"]+)"[^>]*>([\s\S]*?)<[^<>]*parameter/g
    let pm: RegExpExecArray | null
    while ((pm = paramRe.exec(body))) {
      const key = pm[1]
      const raw = pm[2].trim()
      if (key === 'say') {
        say = raw
        continue
      }
      let val: unknown = raw
      try {
        val = JSON.parse(raw)
      } catch {
        /* keep as the raw string */
      }
      if (key === 'args' && val && typeof val === 'object' && !Array.isArray(val)) Object.assign(args, val as Record<string, unknown>)
      else args[key] = val
    }
    if (action) res.push({ action, args, say })
  }
  return res
}

function extractActions(text: string): Action[] {
  const cleaned = text.replace(/```json|```/g, '')
  const res: Action[] = []
  for (const s of topJsonObjects(cleaned)) {
    try {
      const p = JSON.parse(s) as Record<string, unknown>
      if (!p || typeof p !== 'object' || typeof p.action !== 'string') continue
      const { action, args: a, say, ...rest } = p
      let args: Record<string, unknown>
      if (typeof a === 'string') {
        try {
          const parsed = JSON.parse(a) as unknown
          args = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : { value: a }
        } catch {
          args = { value: a }
        }
      } else if (a && typeof a === 'object' && !Array.isArray(a)) {
        args = { ...rest, ...(a as Record<string, unknown>) }
      } else if (rest && Object.keys(rest).length) {
        args = rest
      } else {
        args = {}
      }
      res.push({ action: action as string, args, say: typeof say === 'string' ? say : undefined })
    } catch {
      /* not valid json - skip */
    }
  }
  if (res.length) return res
  // Nothing parsed as our own JSON protocol - try the native-tool-syntax
  // fallback before giving up and falling through to salvageSay (which
  // would otherwise dump the raw invoke/parameter markup as if it were
  // narration).
  return extractXmlStyleActions(cleaned)
}

/** Salvage narration from a reply we could not fully parse. */
function salvageSay(text: string): string {
  const says = [...text.matchAll(/"say"\s*:\s*"((?:[^"\\]|\\.)*)"/g)].map((m) => {
    try {
      return JSON.parse(`"${m[1]}"`) as string
    } catch {
      return m[1]
    }
  })
  return says.filter(Boolean).join(' ')
}

/** Compact a tool result for the live client preview (small). */
function previewOf(result: unknown, max = 700): string {
  try {
    const s = JSON.stringify(result)
    return s.length > max ? s.slice(0, max) + '…' : s
  } catch {
    return String(result)
  }
}

/** Bound the tool result fed back to the model - with an explicit truncation marker. */
function feedOf(result: unknown, max = 4000): string {
  try {
    const s = JSON.stringify(result)
    if (s.length <= max) return s
    return s.slice(0, max) + ` …[JSON truncated - ${s.length - max} more chars. If you need specific fields, use a narrower tool or filter args instead of re-reading this whole payload.]`
  } catch {
    return String(result)
  }
}

interface UiContext {
  asset?: string
  tf?: string
  chartType?: string
  overlays?: string[]
  subs?: string[]
}

async function buildContextBlock(ui: UiContext): Promise<string> {
  const lines: string[] = []
  try {
    const acc = (await coreGet('/account')) as { ok: boolean; account?: Record<string, number | boolean | string | null>; risk?: Record<string, number> }
    if (acc.ok && acc.account) {
      const a = acc.account
      // The OS can be on either ledger (source: 'paper' | 'iq') - showing the
      // paper balance while the user is actually connected to and trading on
      // IQ (practice or real) is actively misleading, not just mislabeled.
      // account() on the backend already computes the right balance/P&L for
      // whichever ledger is active; mirror that choice here instead of
      // hardcoding the paper fields.
      const onIQ = a.source === 'iq'
      const balance = onIQ ? Number(a.liveBalance ?? a.balance ?? 0) : Number(a.balance ?? 0)
      const label = onIQ ? `Live (IQ ${a.balanceMode ?? 'PRACTICE'})` : 'Paper'
      lines.push(`- ${label} account: balance $${balance.toFixed(2)}, day P&L $${Number(a.dayPnl ?? 0).toFixed(2)}, total P&L $${Number(a.totalPnl ?? 0).toFixed(2)}, kill switch ${a.killSwitch ? 'ENGAGED' : 'off'}`)
    }
  } catch {
    /* ignore */
  }
  try {
    const pos = (await coreGet('/positions?status=open')) as { ok: boolean; positions?: { asset: string; side: string; kind: string; amount: number; status: string; strike?: number }[] }
    if (pos.ok && pos.positions?.length) {
      lines.push(`- Open positions (${pos.positions.length}): ${pos.positions.slice(0, 6).map((p) => `${p.asset} ${p.side} ${p.kind} $${p.amount}`).join('; ')}`)
    } else {
      lines.push('- Open positions: none')
    }
  } catch {
    /* ignore */
  }
  const view = [
    ui.asset ? `asset ${ui.asset}` : null,
    ui.tf ? `timeframe ${ui.tf}` : null,
    ui.chartType ? `${ui.chartType} chart` : null,
    ui.overlays?.length ? `overlays: ${ui.overlays.join(', ')}` : null,
    ui.subs?.length ? `sub-panes: ${ui.subs.join(', ')}` : null,
  ]
    .filter(Boolean)
    .join(', ')
  lines.push(`- User is viewing: ${view || 'unknown'}`)
  // persistent copilot memory - auto-injected so the agent ALWAYS knows what
  // it has previously learned about this user (preferences, setups, lessons)
  try {
    const mem = (await coreGet('/notes?limit=12')) as { ok: boolean; notes?: { id: number; kind: string; content: string }[] }
    if (mem.ok && mem.notes?.length) {
      lines.push(`- YOUR PERSISTENT MEMORY (${mem.notes.length} notes, newest first - these survive restarts; update them via memory_save/memory_forget):`)
      for (const n of mem.notes.slice(0, 12)) lines.push(`  · [${n.kind}] ${n.content}`)
    }
  } catch {
    /* memory is best-effort */
  }
  return `OS CONTEXT (live, ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC):\n${lines.join('\n')}`
}

export async function GET(req: NextRequest) {
  const session = req.nextUrl.searchParams.get('session') ?? 'default'
  try {
    const history = (await coreGet(`/chat?session=${encodeURIComponent(session)}`)) as { ok: boolean; messages?: { role: string; content: string; ts: number }[] }
    return NextResponse.json({ ok: true, messages: history.ok ? history.messages ?? [] : [] })
  } catch (err) {
    return NextResponse.json({ ok: false, error: (err as Error).message }, { status: 500 })
  }
}

export async function DELETE(req: NextRequest) {
  const session = req.nextUrl.searchParams.get('session') ?? 'default'
  try {
    await corePost('/chat_clear', { session })
    return NextResponse.json({ ok: true })
  } catch (err) {
    return NextResponse.json({ ok: false, error: (err as Error).message }, { status: 500 })
  }
}

export async function POST(req: NextRequest) {
  let sessionId = 'default'
  let userMessage = ''
  let ui: UiContext = {}
  let overrideMode = false
  try {
    const body = (await req.json()) as { sessionId?: string; message?: string; ui?: UiContext }
    sessionId = body.sessionId ?? 'default'
    userMessage = (body.message ?? '').trim()
    ui = body.ui ?? {}
    if (!userMessage) {
      return NextResponse.json({ ok: false, error: 'message required' }, { status: 400 })
    }
    // "/override" is the user's own explicit, literal pre-authorization to
    // skip the usual step-by-step "shall I proceed?" confirmation dance for
    // THIS message only - it does not bypass the research gate's actual
    // checks, it bypasses the back-and-forth around them. Stripped off
    // before it reaches the model as the visible message; the directive it
    // triggers is injected into SYSTEM instead (see overrideMode below) so
    // it can't be confused with ordinary conversation text or re-triggered
    // by the model quoting the word back.
    if (/^\/override\b/i.test(userMessage)) {
      overrideMode = true
      userMessage = userMessage.replace(/^\/override\b/i, '').trim()
      if (!userMessage) {
        return NextResponse.json({ ok: false, error: '/override needs a prompt after it - e.g. "/override deploy ensemble-vote on GBPJPY-OTC 5m, members pattern-confluence+confluence-full, $10 stake"' }, { status: 400 })
      }
    }
  } catch (err) {
    return NextResponse.json({ ok: false, error: (err as Error).message }, { status: 400 })
  }

  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false
      const emit = (ev: StreamEvent) => {
        if (closed) return
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(ev)}\n\n`))
        } catch {
          closed = true
        }
      }

      const trace: TraceEntry[] = []
      try {
        emit({ type: 'status', text: 'loading OS context…' })
        const contextBlock = await buildContextBlock(ui)
        const OVERRIDE_DIRECTIVE =
          '\n\nOVERRIDE MODE IS ACTIVE FOR THIS MESSAGE ONLY (the user prefixed it with /override - that literal prefix IS their explicit, pre-authorized instruction, equivalent to them saying "force it / deploy anyway" after seeing a failure, decided BEFORE this turn even started). What override changes: skip the step-by-step "shall I run X? / want me to proceed?" dance entirely for this one request - run every validation call the request actually needs (walkforward/asset_sweep/optimize_strategy as appropriate) back to back in as few turns as possible, then go straight to bot_create/bot_toggle. What override does NOT change: you still run the real checks and still read their real results before arming anything - you are not allowed to skip walkforward and just arm blind. If the research gate passes on what you tested, arm it cleanly (force omitted). If it fails, arm it anyway with force:true (this is exactly the user consent that force requires - /override on this message IS that consent, so do not ask for it again) and say plainly in your final answer that it is forcedUnvalidated and why the gate failed. Either way, your final "say" must state the actual numbers you tested (verdict, OOS trades, net, win rate) - override skips asking permission, it never skips showing what was actually run. If the request is ambiguous (asset/strategy/stake genuinely unspecified with no sane default), make the most reasonable call yourself and say what you assumed rather than stopping to ask - that is also part of what override means.'
        const SYSTEM = `${SYSTEM_BASE}${overrideMode ? OVERRIDE_DIRECTIVE : ''}\n\n${contextBlock}`

        // recent conversation for continuity
        let recent: ChatMsg[] = []
        try {
          const history = (await coreGet(`/chat?session=${encodeURIComponent(sessionId)}`)) as { ok: boolean; messages?: { role: string; content: string }[] }
          recent = (history.ok ? history.messages ?? [] : [])
            .slice(-10)
            .map((m) => ({
              role: m.role as 'assistant' | 'user',
              // Task 58 (P3): the last-10 pull was the one unbounded prompt
              // component - a single pasted 100k-char message rode along on
              // every later request. Cap each message, keep the tail.
              content: m.content.length > 4000 ? `…${m.content.slice(-4000)}` : m.content,
            }))
        } catch {
          /* first message ever - fine */
        }

        const messages: ChatMsg[] = [...recent, { role: 'user', content: userMessage }]

        let failedBatches = 0
        let narrationStalls = 0
        for (let iter = 0; iter < 8 && !closed && !req.signal.aborted; iter++) {
          emit({ type: 'status', text: iter === 0 ? 'thinking…' : 'reasoning over results…' })
          const payloadMessages: ChatMessage[] = [
            { role: 'system', content: SYSTEM },
            ...messages.map((m) => ({ role: m.role, content: m.content })),
          ]
          const completion = await chatComplete({
            messages: payloadMessages,
            timeoutMs: 90_000,
            signal: req.signal,
          })
          if (iter === 0) emit({ type: 'status', text: `brain: ${completion.provider}/${completion.model}` })
          const raw = completion.content
          const actions = extractActions(raw)

          if (!actions.length) {
            // The exact failure mode that produced the "I keep saying I'm
            // calling it but never do" loop: the model narrates intent in
            // prose ("Running the walkforward now.", "Emitting it now.")
            // instead of ever emitting the {"action": ...} JSON, and this
            // branch used to finalize on that prose immediately - reporting
            // "done" while nothing ran. One bounded corrective retry: if the
            // text reads like it meant to act (or override mode expects it
            // to), tell it plainly that nothing ran and demand the real JSON
            // action, instead of accepting narration as the answer.
            const looksLikeIntent = /\b(running|emitting|calling|will run|going to run|let me run|i'll run|executing)\b/i.test(raw)
            if (narrationStalls === 0 && iter < 7 && (looksLikeIntent || overrideMode)) {
              narrationStalls++
              messages.push({ role: 'assistant', content: raw })
              messages.push({
                role: 'user',
                content:
                  'That reply was plain text describing a tool call rather than making one - it contained no {"action": ...} JSON, so nothing actually ran. Stop narrating intent and respond with ONLY the real JSON action object now, nothing before or after it (e.g. {"action":"walkforward","args":{...}}). If you are genuinely finished with nothing left to run, respond with {"action":"final","say":"<your answer>"} instead - but do not claim a result you have not actually gotten from a tool.',
              })
              continue
            }
            const final = salvageSay(raw) || raw || 'I could not produce a structured response - please rephrase.'
            emit({ type: 'final', text: final })
            await persist(sessionId, userMessage, final)
            break
          }

          // split batch into leading tool calls + optional trailing final
          const finalIdx = actions.findIndex((a) => a.action === 'final')
          const batch = finalIdx === -1 ? actions : actions.slice(0, finalIdx)
          const pendingFinal = finalIdx !== -1 ? actions[finalIdx].say : undefined

          if (!batch.length) {
            const final = pendingFinal ?? raw
            emit({ type: 'final', text: final })
            await persist(sessionId, userMessage, final)
            break
          }

          for (const act of batch) {
            if (req.signal.aborted || closed) break
            if (act.say) emit({ type: 'say', text: act.say })
            const tool = TOOLS.find((t) => t.name === act.action)
            const id = trace.length + 1
            // normalize tf tokens ("60m"/"1hr"/"hourly" -> "1h") before the
            // client preview AND the actual dispatch, so what's shown and
            // what's sent always match - a plausible-but-wrong tf otherwise
            // silently looks up an empty bucket and comes back "no data".
            const normArgs = normalizeToolArgs(act.args ?? {})
            emit({ type: 'tool_start', id, tool: act.action, args: normArgs })
            const t0 = Date.now()
            let result: unknown
            let ok = true
            if (!tool) {
              result = { ok: false, error: `unknown tool ${act.action}` }
              ok = false
            } else {
              try {
                result = await tool.run(normArgs, { emit, signal: req.signal })
                if (result && typeof result === 'object' && 'ok' in (result as Record<string, unknown>)) {
                  ok = Boolean((result as Record<string, unknown>).ok)
                }
              } catch (err) {
                result = { ok: false, error: (err as Error).message }
                ok = false
              }
            }
            const ms = Date.now() - t0
            trace.push({ tool: act.action, args: normArgs, result, say: act.say, ms, ok })
            // preview feeds both the client card renderers and the expandable raw view
            emit({ type: 'tool_end', id, tool: act.action, ms, ok, preview: previewOf(result, 4000) })
            messages.push({ role: 'assistant', content: JSON.stringify({ action: act.action, say: act.say }) })
            messages.push({
              role: 'user',
              content: `TOOL_RESULT ${act.action}: ${feedOf(result, 4000)}\n\nYou now have the tool result. If you need more data call another tool (you may batch several), otherwise respond with {"action": "final", "say": "<your full answer>"}.`,
            })
          }

          // circuit breaker: two consecutive all-failed batches mean the model is
          // stuck in a retry loop - synthesize from what we have instead of burning budget
          const batchResults = trace.slice(-batch.length)
          if (batchResults.length === batch.length && batchResults.every((t) => t.ok === false)) {
            failedBatches++
          } else {
            failedBatches = 0
          }

          const synthesize = (why: string) => {
            const says = trace.map((t) => t.say).filter(Boolean).join(' ')
            const final =
              pendingFinal ||
              says ||
              `I ran ${trace.length} tool call(s) (${[...new Set(trace.map((t) => t.tool))].join(', ')}) but ${why}. Ask again or narrow the question for a fuller read-out.`
            emit({ type: 'final', text: final })
            void persist(sessionId, userMessage, final)
          }

          if (failedBatches >= 2) {
            synthesize('kept hitting tool errors')
            break
          }

          // a final emitted alongside a tool batch still waits for the next
          // iteration so the model can compose with fresh results.
          if (iter === 7) {
            synthesize('ran out of reasoning budget')
          }
        }

        emit({ type: 'done', reply: '', trace })
      } catch (err) {
        const msg = (err as Error).message || 'unknown error'
        const friendly = /429|too many request/i.test(msg)
          ? 'The AI provider rate-limited us - give it a few seconds and ask again.'
          : /timeout/i.test(msg)
            ? 'The model took too long to respond - try a narrower question.'
            : msg
        emit({ type: 'error', message: friendly })
      } finally {
        closed = true
        try {
          controller.close()
        } catch {
          /* already closed */
        }
      }
    },
  })

  return new Response(stream, {
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    },
  })
}

async function persist(session: string, userMsg: string, reply: string) {
  try {
    await corePost('/chat_save', { session, role: 'user', content: userMsg })
    await corePost('/chat_save', { session, role: 'assistant', content: reply })
  } catch {
    /* chat persistence is best-effort */
  }
}
