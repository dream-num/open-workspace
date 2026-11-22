# Wave 1 (launched 2026-11-22 ~17:40 JST), base feat/complete-suite 3748e42
aad8db6bbfdf8baf3 wp/n1-storage      ow-n1-storage      N1 K4 W11 W12   mig 20-29
ae6602bad674fc9e0 wp/t1-office-tools ow-t1-office-tools T1 T5           mig 30-39
abcb119f1faf8dd6c wp/c1-copilot      ow-c1-copilot      C1              mig 40-49
ab6a54f99d994ee30 wp/pe1-people      ow-pe1-people      W16 PE1         mig 50-59
a35d9d5cabf4176ce wp/l1-calendar     ow-l1-calendar     G4 L1           mig 60-69
aedb14488fb2a3e4c wp/f1-flows        ow-f1-flows        F1 F2           mig 70-79
a86ca5768d89363a6 wp/s1-sites        ow-s1-sites        S1 S2 S3 S4     mig 80-89
a5ab8c13f0a5f8ee4 wp/x3-programs     ow-x3-programs     X3 X7 X5        mig 90-99
# Integration: /home/claude/open-workspace-suite feat/complete-suite (not pushed yet). One PR at the end.
# Next migration block: 100+
# Wave 2 plan: M1 chat + K3 notifications; E1-E4,E8 mail; R1-R4 calls/meet; EN1-EN3 enterprise; U2 U4 MW1 interface; G3.2 G5 G6 G9 globalization; A2 V1 KG1; L2 todos; WA1
# Wave 2a (launched ~17:50 JST), base 3748e42
a18b5c587c2fa037d wp/e1-mail   ow-e1-mail   E1 E2 E3 E4 E8  mig 100-109
a9a2ddcbe6fc55181 wp/m1-chat   ow-m1-chat   M1              mig 110-119
a922a40df75828e3b wp/r1-calls  ow-r1-calls  R1 R2 R3 R4     mig 120-129
# Remote isolation is denied: everything local. Next migration block 130+.
# 20:40 JST: session server restarted. Done: t1-office-tools (43d9d51), n1-storage (10f1447), x3-programs (2f81af4). Resumed the other 8 by SendMessage.
# Mac runner: ~/Documents/GitHub/workspace-dev/ow-runner/runner.mjs (port slots 1-3 => +10000*k). heavy.sh remote-first.
ac5fee64449f599cf integrator (open-workspace-suite, feat/complete-suite) - merged x3, n1 (+0048 renumber); now t1 (0047->0049)
# Wave 2b (launched ~20:55 JST) base cff6302
wp/g9-regions G9 A2 mig 140-149 | wp/kg1-knowledge KG1 KG2 mig 150-159 | wp/k3-notifications K3 mig 130-139 | wp/v1-voice V1 V4 mig 160-169 | wp/n0-one-command N0 mig 170-179
ad13d6d006de033ed g9-regions | a9b0b5753b3d36d9a kg1-knowledge | a6a94784100475080 k3-notifications | a52e2d96df90d9c90 v1-voice | a00f04a41d6f31fe9 n0-one-command

# 21:10 JST 2026-11-22: the account's weekly limit was hit (resets Nov 26, 04:00 Asia/Tokyo). Every agent stopped.
# Saved on origin: feat/complete-suite at cff6302 (x3 + n1 merged, decision 0048), every wp/* branch, and wip/* snapshots of
# uncommitted work (f1-flows, l1-calendar, m1-chat, pe1-people, s1-sites, integration-merging-t1 = the integrator's half-done merge of t1).
# Resume by SendMessage to the agent ids (transcripts saved):
#   finished, to merge: t1-office-tools 43d9d51 (integrator ac5fee64449f599cf was merging it; 0047 -> 0049)
#   in flight: c1 abcb119f1faf8dd6c | people ab6a54f99d994ee30 | calendar a35d9d5cabf4176ce | flows aedb14488fb2a3e4c
#              sites a86ca5768d89363a6 | mail a18b5c587c2fa037d | chat a9a2ddcbe6fc55181 | calls a922a40df75828e3b
#   barely started (no commits): g9+a2 ad13d6d006de033ed | kg1+kg2 a9b0b5753b3d36d9a | k3 a6a94784100475080 | v1+v4 a52e2d96df90d9c90 | n0 a00f04a41d6f31fe9
# Not started: EN1-EN3, U2 U4 MW1, G3.2 G5 G6, L2 L3, WA1-WA4, R5-R10, V2 V3 V5, A3 A4, N2-N8, F3 F4 X6, G7 G8 G10, E5, K5 W10, MW2 U3, KG3, later ones.
# Pace after the reset: at most 3 agents at a time unless the owner says otherwise.
# 20:56 JST: owner added quota ("直接跑"); model now claude-fable-5-2. All 14 agents resumed by SendMessage (integrator + 8 in flight + 5 new). Runner alive with port slots.
# The Nov 26 scheduled check-in (trig_01BnEAFrCB96iswCJR43RUrn) could not be deleted (permission denied); treat it as a plain check-in.
# Wave 2c (launched ~21:10 JST) base f273971 (t1 merged, decision 0049)
a1c1147cb7d733190 wp/en1-enterprise EN1 EN3 mig 180-189 | a1b2e50679ee8095a wp/en2-protected EN2 mig 190-199 | aae449d8f627cc6e6 wp/a3-translation A3 mig 200-209
ace7f4311ea8df909 wp/w10-embedding W10 U4 K5 mig 210-219 | ab45af653e40e8e02 wp/mw1-mobile MW1 MW2 mig 220-224 | a7173863b1310e991 wp/g5-text G3.2 G5 mig 230-239
# New rule in brief.md: each agent merges origin/feat/complete-suite into its branch and verifies before reporting. Next migration block: 240+.
# Still not started: U2, G6, L2, L3, WA1-WA4, R5-R10, V2 V3 V5, A4, N2-N8, F3 F4 X6, G7 G8 G10 (+17 languages), E5, U3, KG3; later: E6 E7 L4 WA5 N9.
