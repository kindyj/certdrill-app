## Intent
<!-- What is this change for? Re-read the original requirement and confirm this PR
     does what was intended (rubric D6.3), not just that it runs. -->

## AI involvement
<!-- Did AI write a meaningful portion of this diff? If so, the person merging is
     the documented owner of correctness and compliance for it (rubric D6.1). -->
- [ ] AI-assisted (a meaningful portion was AI-authored)

## AI Code Review Checklist
_Use on every PR where AI wrote a meaningful portion of the code._

**Correctness**
- [ ] External API/library calls verified against the installed version (no hallucinated methods)
- [ ] Error handling is substantive — not swallowed, no ambiguous sentinel returns
- [ ] Edge cases covered: null/empty input, boundary values, error paths
- [ ] No re-implementation of a utility that already exists (grepped)
- [ ] Every function name accurately describes what it does

**Security**
- [ ] No SQL / shell string concatenation with user input (parameterized only)
- [ ] No hardcoded secrets, tokens, or plausible-format fake credentials
- [ ] No TLS verification disabled
- [ ] No PII in logs, error messages, or analytics events
- [ ] No custom cryptographic implementations

**Architecture**
- [ ] No new dependency for something implementable in <20 lines
- [ ] No new abstraction without ≥2 concrete use cases already in the codebase
- [ ] Consistent with existing naming and error-handling conventions (see CLAUDE.md)

**Testing**
- [ ] Tests authored independently of the implementation (or written before)
- [ ] Tests cover failure paths and edge cases, not just the happy path

**Debt**
- [ ] All TODO/FIXME/"for now" comments resolved or converted to tracked issues

## Heightened-Review Zone
- [ ] This PR touches a CODEOWNERS heightened-review file (auth / admin / AI spend) — I read those diffs deliberately, or it touches none.
