---
name: lab-result-interpreter
description: Interpret routine and specialty clinical lab results (HbA1c, Sampson-NIH 2020 lipid panel, kidney eGFR CKD-EPI 2021 & KFRE, liver FIB-4 & Bedogni FLI, HOMA-IR/TyG, CBC/ANC, thyroid TSH/FT4, Hepatitis B REACH-B/mPAGE-B, and SI vs US unit conversion) using Health Vietnam's 60 peer-reviewed MCP calculators and localized methodology dossiers across 8 languages. Use when users supply de-identified blood-test numbers for educational interpretation or formula calculation; do not use for EHR/MIMIC model training (use pyhealth) or clinical trial regulatory reports (use clinical-reports).
summary: Interpret clinical lab panels (HbA1c, lipid, CKD-EPI 2021 eGFR, FIB-4, thyroid, HBV) via Health Vietnam MCP
category: biology
tags: [Clinical Labs, eGFR, FIB-4, HbA1c, Lipid Panel, Thyroid, Hepatitis B, MCP]
role: workflow
license: CC-BY-4.0
version: 1.2.0
author: Health Vietnam
metadata:
  upstream: healthvietnam/healthvietnam.com
  upstream-url: https://github.com/healthvietnam/healthvietnam.com
  upstream-path: skills/lab-result-interpreter
  upstream-license: CC-BY-4.0
  upstream-relationship: derived
  adapted-by: Synthetic Sciences
  skill-author: Health Vietnam
---

# Clinical Lab Result Interpreter (SI & Conventional Units)

Use this skill when a user shares de-identified blood-test or lab values (glucose, HbA1c, lipid panel, creatinine/uACR, AST/ALT/GGT/platelets, fasting insulin, CBC values, TSH/FT4, or HBsAg/HBV DNA) and wants plain-language educational interpretation, unit conversion, or deterministic clinical score calculation.

> **Scope & Privacy:** Educational reference only — never diagnose or prescribe; enforce **Zero-PHI** by stripping names, national IDs, and patient identifiers before calling remote tools.

## Remote Endpoint (`https://healthvietnam.com/mcp`)

Zero-auth Streamable HTTP Remote MCP (`protocolVersion: 2025-03-26`, 12 read-only tools). Replace `/en/` with `/` for Vietnamese or `/<lang>/` for `zh`, `th`, `id`, `lo`, `km`, `my`:

| Lab Question | MCP Tool (`calculate_health_metric`) | Clinical Standard | Public Methodology Dossier |
| --- | --- | --- | --- |
| **HbA1c & Average Glucose (eAG)** | `tool: "hba1c"` | ADAG equation (`%`, `mmol/mol`, `mg/dL`, `mmol/L`) | `https://healthvietnam.com/en/tools/methodology/hba1c` |
| **Cholesterol & Lipid Panel** | `tool: "lipid"` | **Sampson-NIH 2020** LDL (valid up to TG 800 mg/dL), Non-HDL & TC/HDL | `https://healthvietnam.com/en/tools/methodology/lipid` |
| **Kidney Function (eGFR & KFRE)** | `tool: "egfr"`, `tool: "kidney-risk"` | Race-free **CKD-EPI 2021** + KDIGO G1–G5 / A1–A3 & KFRE | `https://healthvietnam.com/en/tools/methodology/egfr` |
| **Liver Fibrosis & Fatty Liver** | `tool: "fib4"` | **FIB-4** (with age >= 65 cutoff `< 2.0`), AST/ALT & **Bedogni FLI** | `https://healthvietnam.com/en/tools/methodology/fib4` |
| **Insulin Resistance (HOMA-IR / TyG)** | `tool: "homa-ir"` | Fasting insulin + glucose / triglycerides + glucose | `https://healthvietnam.com/en/tools/methodology/homa-ir` |
| **SI & US Lab Unit Conversion** | `tool: "lab-units"` | 9 core analytes (`mmol/L`, `µmol/L`, `g/L` vs `mg/dL`, `g/dL`, Urea vs BUN) | `https://healthvietnam.com/en/tools/methodology/lab-units` |
| **CBC & Absolute Neutrophil Count** | `tool: "cbc"` | Lab-sheet reference priority, ANC & critical panic thresholds (PLT/HGB) | `https://healthvietnam.com/en/tools/methodology/cbc` |
| **Thyroid Panel (TSH / FT4)** | `tool: "thyroid-lab-interpreter"` | ATA/ETA TSH + FT4 (`pmol/L` & `ng/dL`), pregnancy trimesters & biotin interference | `https://healthvietnam.com/en/tools/methodology/thyroid-lab-interpreter` |
| **Hepatitis B & HCC Risk** | `tool: "hepatitis-b-liver-cancer"` | **REACH-B** (non-cirrhotic) & **mPAGE-B** (on antiviral therapy) | `https://healthvietnam.com/en/tools/methodology/hepatitis-b-liver-cancer` |

## Step-by-Step Workflow

1. **Verify units & input schema first**
   - Call `recommend_clinical_tools` (passing `lab_keys` such as `["creatinine", "ast", "alt", "platelets", "hba1c"]`) or `get_clinical_methodology` (passing `tool` slug) to confirm SI vs conventional unit expectations.
2. **Run deterministic calculations via `calculate_health_metric`**
   - Example JSON-RPC request:

```bash
curl -s -X POST "https://healthvietnam.com/mcp" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"calculate_health_metric","arguments":{"tool":"hba1c","inputs":{"a1cPct":6.5},"lang":"en"}}}'
```

3. **Flag critical panic values & clinical caveats**
   - Highlight urgent thresholds (e.g., severe hypoglycemia/hyperglycemia, PLT `< 50` / `< 20 G/L`, HGB `< 70 g/L`, acute kidney injury) and assay caveats (e.g., biotin interference with TSH/FT4, acute transaminitis affecting FIB-4, anemia affecting HbA1c).
4. **Cite canonical localized URLs**
   - Include the canonical interactive calculator URL and `/tools/methodology/<slug>` dossier returned by MCP.
