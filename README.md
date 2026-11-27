[![make.fun bounty](https://img.shields.io/badge/make.fun-bounty-blue)](https://make.fun/bounty/png-squeeze-01-run-20261127)

# png-squeeze-asl666

Squeeze screenshots into the smallest PNG — a Paeth/Up hybrid with
alpha-channel separation.

For make.fun's ["Squeeze screenshots into the smallest PNG, 27 November 2026"](https://make.fun/bounty/png-squeeze-01-run-20261127) bounty ($100 in USDC).

## How it works

`main.ts` (Node built-ins only: `fs`, `path`, `zlib`) reads
`/input/<id>/image.png` for the 8 screenshots of a set (1280×720 RGBA) and
writes `/output/<id>/image.png`, lossless, as small as it can:

- **Colour-type reduction** — palette (≤256 colours, in count order and in
  luminance order), grey, grey+alpha, RGB, RGBA, plus a `tRNS` key when every
  non-opaque pixel shares one fully-transparent value.
- **Paeth/Up hybrid with alpha-channel separation** — the core of this entry.
  For RGBA rows the RGB channels and the alpha channel are scored by
  different cost models and the row filter minimises the combined cost: RGB
  by the sum of |signed| filtered bytes (Paeth first on ties), alpha by the
  same sum *plus* a surcharge on every non-zero alpha delta, because alpha
  is usually flat or a sharp mask, so the filter that zeroes the alpha
  channel (Up / None) must be able to beat Paeth even when Paeth wins RGB.
  Plain min-sum and fewest-distinct-byte-pairs plans are screened beside it.
- **zlib** — every candidate is screened at level 6; the two best are
  re-compressed at level 9 under three strategies and the smallest file wins.

Deterministic: fixed work, no clock, no randomness — two runs write the
same bytes. The whole set runs well inside the 60 s wall.

## License

MIT — see [LICENSE](LICENSE).
