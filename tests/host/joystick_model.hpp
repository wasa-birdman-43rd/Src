// 操縦桿と入力回路の模型。Cockpit仕様 §8.3〜§8.5の部品の値から、ADCに届く比を計算する。
#pragma once

#include <array>
#include <cmath>
#include <utility>

enum class Wiring {
    kGood,
    kOpenWiper,      // 3番の断線
    kOpenTop,        // 1番の断線
    kOpenRtn,        // 2番の断線
    kUnplugged,      // コネクタ抜け
    kShortTopRtn,    // 1–2番の短絡
    kShortRtnWiper,  // 2–3番の短絡
    kShortTopWiper,  // 1–3番の短絡
    kTopToGround,
    kRtnToGround,
    kWiperToGround,
    kCount
};

struct Ratios {
    double wiper;
    double rtn;
};

// 抵抗の網を解く。positionは操縦桿の位置（0が下端、1が上端）。電源を1とした電圧を返す。
inline Ratios solve_joystick(double position, Wiring wiring, double pot_ohm = 10e3) {
    enum Node { kTop, kWiper, kRtn, kPotTop, kPotWiper, kPotRtn, kNodes };
    std::array<std::array<double, kNodes + 1>, kNodes> a{};
    const auto connect = [&a](int n, int m, double ohm) {
        const double g = 1 / ohm;
        a[n][n] += g;
        a[m][m] += g;
        a[n][m] -= g;
        a[m][n] -= g;
    };
    const auto to_supply = [&a](int n, double ohm) {
        a[n][n] += 1 / ohm;
        a[n][kNodes] += 1 / ohm;
    };
    const auto to_ground = [&a](int n, double ohm) { a[n][n] += 1 / ohm; };
    constexpr double kWire = 0.01, kOpen = 1e12;

    to_supply(kTop, 3.3e3);
    to_supply(kWiper, 470e3);
    to_ground(kRtn, 1e3);
    a[kWiper][kNodes] -= 0.2e-6 / 3.2;  // 保護素子とADCのリーク 0.2 µA
    const bool unplugged = wiring == Wiring::kUnplugged;
    connect(kTop, kPotTop, wiring == Wiring::kOpenTop || unplugged ? kOpen : kWire);
    connect(kWiper, kPotWiper, wiring == Wiring::kOpenWiper || unplugged ? kOpen : kWire);
    connect(kRtn, kPotRtn, wiring == Wiring::kOpenRtn || unplugged ? kOpen : kWire);
    connect(kPotTop, kPotWiper, pot_ohm * (1 - position) + 0.1);
    connect(kPotWiper, kPotRtn, pot_ohm * position + 0.1);
    if (wiring == Wiring::kShortTopRtn) connect(kTop, kRtn, kWire);
    if (wiring == Wiring::kShortRtnWiper) connect(kRtn, kWiper, kWire);
    if (wiring == Wiring::kShortTopWiper) connect(kTop, kWiper, kWire);
    if (wiring == Wiring::kTopToGround) to_ground(kTop, kWire);
    if (wiring == Wiring::kRtnToGround) to_ground(kRtn, kWire);
    if (wiring == Wiring::kWiperToGround) to_ground(kWiper, kWire);

    for (int i = 0; i < kNodes; ++i) {  // ガウスの消去法
        int pivot = i;
        for (int r = i + 1; r < kNodes; ++r) {
            if (std::abs(a[r][i]) > std::abs(a[pivot][i])) pivot = r;
        }
        std::swap(a[i], a[pivot]);
        for (int r = 0; r < kNodes; ++r) {
            if (r == i) continue;
            const double factor = a[r][i] / a[i][i];
            for (int c = i; c <= kNodes; ++c) a[r][c] -= factor * a[i][c];
        }
    }
    return {a[kWiper][kNodes] / a[kWiper][kWiper], a[kRtn][kNodes] / a[kRtn][kRtn]};
}

// コンデンサの遅れを加えた操縦桿1本。
class Joystick {
  public:
    explicit Joystick(double position = 0.5) : position(position) {
        now_ = solve_joystick(position, wiring);
    }

    Ratios advance(double ms) {
        if (position != solved_position_ || wiring != solved_wiring_) {  // 同じ計算を繰り返さない
            goal_ = solve_joystick(position, wiring);
            solved_position_ = position;
            solved_wiring_ = wiring;
        }
        // ワイパの線が切れると、470 kΩだけで10 nFを充電する。それ以外は0.1 ms以下。
        const bool open = wiring == Wiring::kOpenWiper || wiring == Wiring::kUnplugged;
        now_.wiper += (goal_.wiper - now_.wiper) * (1 - std::exp(-ms / (open ? 4.7 : 0.03)));
        now_.rtn = goal_.rtn;
        return now_;
    }

    double position;
    Wiring wiring = Wiring::kGood;

  private:
    Ratios now_;
    Ratios goal_{};
    double solved_position_ = -1;
    Wiring solved_wiring_ = Wiring::kGood;
};
