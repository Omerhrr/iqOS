-- Kalman OU Z for IQ Option (Quadcode Script)
-- z = (close - theta) / sigma_eq : how many standard deviations price sits from its Ornstein-Uhlenbeck equilibrium.
-- Beyond +2 = stretched above (fade down idea), beyond -2 = stretched below (fade up idea). Same maths as IQAIR//OS "Kalman OU Z".
instrument { name = "Kalman OU Z", overlay = false }

window = input (240, "Estimation window", input.integer, 30, 500)
input_group {
    "Z line",
    z_color = input { default = "#A78BFA", type = input.color },
    z_width = input { default = 1, type = input.line_width }
}
input_group {
    "Levels",
    zero_color = input { default = rgba(255,255,255,0.15), type = input.color },
    hi_color   = input { default = rgba(255,108,88,0.50), type = input.color },
    lo_color   = input { default = rgba(37,225,84,0.50), type = input.color },
    lv_width   = input { default = 1, type = input.line_width }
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

zs = make_series ()
if fit_ok and sig_eq > 1e-12 then
    local zz = (get_value (close) - theta) / sig_eq
    if zz > 12 then zz = 12 end
    if zz < -12 then zz = -12 end
    zs:set (zz)
end

hline { value = 2,  color = hi_color,   width = lv_width }
hline { value = -2, color = lo_color,   width = lv_width }
hline { value = 0,  color = zero_color, width = lv_width }
plot (zs, "Kalman OU Z", z_color, z_width)
