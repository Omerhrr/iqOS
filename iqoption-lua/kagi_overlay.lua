-- Kagi Overlay (with thick / thin line) for IQ Option (Quadcode Script)
-- A time-anchored Kagi ribbon: the line follows the running extreme of the current leg and only flips direction when price
-- retraces by one "reversal" (ATR x multiplier). Green = up leg, red = down leg.
-- THICK (yang) after price breaks above the last shoulder (the high before the last down-reversal),
-- THIN (yin) after price breaks below the last waist (the low before the last up-reversal). The thickness can flip mid-leg.
-- Reversal size uses each bar's ATR (no look-ahead), so past colours and widths never change.
instrument { name = "Kagi Overlay", overlay = true }

atr_period = input (14, "ATR period", input.integer, 2, 200)
atr_mult   = input (1,  "Reversal = ATR x", input.double, 0.1, 10, 0.1)
input_group {
    "Up leg",
    up_color = input { default = "#25E154", type = input.color }
}
input_group {
    "Down leg",
    dn_color = input { default = "#FF6C58", type = input.color }
}
input_group {
    "Line width",
    thick_width = input { default = 3, type = input.line_width },
    thin_width  = input { default = 1, type = input.line_width }
}

local function ok (v)
    return v ~= nil and v == v and v > -1e300 and v < 1e300
end

local rev_s = rma (tr, atr_period) * atr_mult
ext = make_series ()
dirs = make_series ()
thk = make_series ()
shd = make_series ()
wst = make_series ()
up_thick = make_series ()
up_thin = make_series ()
dn_thick = make_series ()
dn_thin = make_series ()

local c = get_value (close)
local r = get_value (rev_s)
if ok (r) and r > 0 then
    local e = get_value (ext [1])
    local d = get_value (dirs [1])
    local th = get_value (thk [1])
    local sh = get_value (shd [1])
    local wa = get_value (wst [1])
    if not ok (e) or not ok (d) then
        e = c
        d = 1
        th = 1
        sh = 0 / 0
        wa = 0 / 0
    else
        if not ok (th) then th = 1 end
        -- thickness: break above the last shoulder = thick, break below the last waist = thin
        if ok (sh) and c > sh then th = 1 end
        if ok (wa) and c < wa then th = -1 end
        if d == 1 then
            if c >= e then
                e = c
            elseif e - c >= r then
                sh = e
                d = -1
                e = c
            end
        else
            if c <= e then
                e = c
            elseif c - e >= r then
                wa = e
                d = 1
                e = c
            end
        end
    end
    ext:set (e)
    dirs:set (d)
    thk:set (th)
    if ok (sh) then shd:set (sh) end
    if ok (wa) then wst:set (wa) end
    if d == 1 and th == 1 then up_thick:set (e) end
    if d == 1 and th == -1 then up_thin:set (e) end
    if d == -1 and th == 1 then dn_thick:set (e) end
    if d == -1 and th == -1 then dn_thin:set (e) end
end

plot (up_thick, "Kagi up (thick)", up_color, thick_width)
plot (up_thin,  "Kagi up (thin)",  up_color, thin_width)
plot (dn_thick, "Kagi down (thick)", dn_color, thick_width)
plot (dn_thin,  "Kagi down (thin)",  dn_color, thin_width)
