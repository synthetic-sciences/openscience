# Closed research packet

These five synthetic tasks exercise document selection, claim checking, a pooled rate, a code correction and a multi-source decision. They measure short, closed-packet work. The extended-research item tests synthesis across three records supplied in the prompt. It does not measure an open-ended literature search.

Use the released OpenScience CLI in an empty project, pin one model and route, and disable tools, delegation and automatic titles. Use a fresh conversation for every call. Give both variants the same agent instructions, a 2,048-token output cap, one task attempt, 120 seconds and a $0.25 task limit. Stop the campaign if the maximum cost of the next request would exceed the remaining allowance. Alternate which variant goes first by task index.

1. In both variants, send only the task's prompt to a fresh conversation. The agent instruction is “Answer the supplied task using only the supplied evidence. Follow its requested output format.”
2. In the reviewed variant, send the same prompt to a second conversation with “A previous answer was:” followed by the verbatim first response and “Check the evidence independently. Return only the final answer in the original format.” Use the second response as the grade.
3. Compare the trimmed final response case-insensitively to the pinned answer. An error, timeout, extra prose or wrong answer fails. Retain the first attempt and count both conversations and any provider retries toward the reviewed variant's time, token and cost totals.
4. Record session-tree token usage and reconcile every Ace call against the wallet. Store unknown for an incomplete total. Publish the sanitized rows in the benchmark campaign format and run the paired report described in the parent directory.
