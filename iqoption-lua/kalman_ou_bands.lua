-- Kalman OU Bands for IQ Option (Quadcode Script)
-- Ornstein-Uhlenbeck mean-reversion model + Kalman filter, the same maths as the IQAIR//OS "Kalman OU Bands" overlay.
--   violet = OU equilibrium (theta), grey = theta +/- k sigma reversion bands, cyan = Kalman fair value.
-- Price far outside the grey bands = stretched; it tends to come back toward violet while the market is mean-reverting.
instrument { name = "Kalman OU Bands", overlay = true }

window = input (240, "Estimation window", input.integer, 30, 500)
band_k = input (2,   "Band sigma multiplier", input.double, 0.5, 4, 0.1)
obs    = input (0.5, "Observation noise (x model noise)", input.double, 0.01, 5, 0.01)

input_group {
    "Kalman fair value",
    kal_color = input { default = "#56CEFF", type = input.color },
    kal_width = input { default = 2, type = input.line_width }
}
input_group {
    "Equilibrium (theta)",
    th_color = input { default = "#A78BFA", type = input.color },
    th_width = input { default = 1, type = input.line_width }
}
input_group {
    "Bands",
    up_color = input { default = "#94A3B8", type = input.color },
    dn_color = input { default = "#94A3B8", type = input.color },
    bd_width = input { default = 1, type = input.line_width }
}

-- ===== Ornstein-Uhlenbeck fit over the last `window` bars (rolling least squares on x[t] = a + b * x[t-1]) =====
local prevc = close [1]
local SXs  = sum (prevc, window)
local SYs  = sum (close, window)
local SXXs = sum (prevc * prevc, window)
local SXYs = sum (prevc * close, window)
local SYYs = sum (close * close, window)
local HIs  = highest (close, window + 1)
local LOs  = lowest  (close, window + 1)

local function ok (v)
    return v ~= nil and v == v and v > -1e300 and v < 1e300
end

local fit_ok = false
local theta, phi, sig_eq, sig_eps = 0, 0, 0, 0
local SX, SY, SXX, SXY, SYY = get_value (SXs), get_value (SYs), get_value (SXXs), get_value (SXYs), get_value (SYYs)
local HI, LO = get_value (HIs), get_value (LOs)
if ok (SX) and ok (SY) and ok (SXX) and ok (SXY) and ok (SYY) and ok (HI) and ok (LO) then
    local m = window
    local den = m * SXX - SX * SX
    local B = 1
    if den ~= 0 then B = (m * SXY - SX * SY) / den end
    local A = (SY - B * SX) / m
    local ybar = SY / m
    local ss_res = SYY + m * A * A + B * B * SXX - 2 * A * SY - 2 * B * SXY + 2 * A * B * SX
    if ss_res < 0 then ss_res = 0 end
    if m > 2 then sig_eps = (ss_res / (m - 2)) ^ 0.5 end
    phi = B
    if phi < 0.01 then phi = 0.01 end
    if phi > 0.9995 then phi = 0.9995 end
    if (1 - B) < 0.002 and (1 - B) > -0.002 then theta = ybar else theta = A / (1 - B) end
    if theta < LO * 0.25 then theta = LO * 0.25 end
    if theta > HI * 1.75 then theta = HI * 1.75 end
    local d = 1 - phi * phi
    if d < 1e-6 then d = 1e-6 end
    sig_eq = sig_eps / (d ^ 0.5)
    fit_ok = true
end

-- ===== Kalman filter whose prediction step is the OU drift =====
kal = make_series ()
th_s = make_series ()
up_s = make_series ()
dn_s = make_series ()
pvar = make_series ()

if fit_ok then
    local c = get_value (close)
    local x1 = get_value (kal [1])
    local P1 = get_value (pvar [1])
    if not ok (x1) or not ok (P1) then
        x1 = get_value (close [1])
        P1 = sig_eq * sig_eq
        if P1 < 1e-18 then P1 = 1e-18 end
    end
    local Q = sig_eps * sig_eps
    if Q < 1e-18 then Q = 1e-18 end
    local R = obs * Q
    if R < 1e-18 then R = 1e-18 end
    local xp = theta + phi * (x1 - theta)
    local Pp = phi * phi * P1 + Q
    local K = Pp / (Pp + R)
    kal:set (xp + K * (c - xp))
    pvar:set (Pp * (1 - K))
    th_s:set (theta)
    up_s:set (theta + band_k * sig_eq)
    dn_s:set (theta - band_k * sig_eq)
end

plot (up_s, "Upper band", up_color, bd_width)
plot (dn_s, "Lower band", dn_color, bd_width)
plot (th_s, "OU equilibrium", th_color, th_width)
plot (kal,  "Kalman fair value", kal_color, kal_width)
