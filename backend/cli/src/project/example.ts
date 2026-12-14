import { writeFile } from "node:fs/promises"
import { join } from "node:path"

// Only called during managed-project creation, before the project receipt is committed.
export async function seedExample(directory: string) {
  const files = {
    "README.md": `# Cooler in the shade?

Seven afternoons. Two thermometers. How much cooler was the shaded spot?

This project uses **fictional readings**. You can explore everything here without sending a message or connecting a model.

## Try it

1. Open **Files** and choose **temperatures.csv**. Each row pairs two readings taken at the same time, in degrees Celsius.
2. Select **Distribution** and compare the sun and shade columns. Which afternoon showed the biggest change?
3. Open **findings.md** to check your answer. Edit the conclusion to add a limitation and save your version.

## Go further

Read **compare.py** to see the calculation. Running it is optional. It uses only the Python standard library and reads the CSV beside it.

If you have a model connected, try asking which conclusions this small dataset can support. Sending a message uses your selected model and can incur charges.
`,
    "temperatures.csv": `day,sun_c,shade_c
Monday,28,25
Tuesday,30,26
Wednesday,31,26
Thursday,27,25
Friday,32,26
Saturday,30,27
Sunday,29,24
`,
    "findings.md": `# A week in the park

For these seven fictional afternoons, the shaded spot was **4 °C cooler on average**.

| Measure | Difference |
| --- | ---: |
| Smallest (Thursday) | 2 °C |
| Largest (Friday) | 6 °C |
| Mean | 4 °C |

We subtracted each shade reading from the paired sun reading. The seven differences add up to 28 °C. Dividing by seven gives 4 °C.

## Limitations

The readings cover only one site and one week.
`,
    "compare.py": `"""Check the fictional temperature readings with Python 3."""

import csv
from pathlib import Path
from statistics import mean

with Path(__file__).with_name("temperatures.csv").open(encoding="utf-8", newline="") as source:
    rows = list(csv.DictReader(source))
differences = [(float(row["sun_c"]) - float(row["shade_c"]), row["day"]) for row in rows]
print(f"Mean difference: {mean(value for value, day in differences):g} °C")
for label, (value, day) in (("Smallest", min(differences)), ("Largest", max(differences))):
    print(f"{label}: {value:g} °C on {day}")
`,
  }
  for (const [name, text] of Object.entries(files)) {
    await writeFile(join(directory, name), text, { flag: "wx" })
  }
}
