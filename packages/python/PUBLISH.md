# Publishing olbrain-python-sdk

Releases are published by `.github/workflows/publish-python-sdk.yml` when a tag `py-v<version>` is pushed.

1. Bump `version` in `packages/python/setup.py` and `__version__` in `packages/python/olbrain/__init__.py`, and merge to `main`.
2. Tag the merge commit: `git tag py-v0.9.0 <sha> && git push origin py-v0.9.0`.
3. The workflow checks that the tag matches `__version__`, runs the tests, builds, checks the built files carry the same version, and publishes to PyPI.

Publishing uses PyPI trusted publishing (GitHub OIDC): `olbrain-python-sdk` on pypi.org trusts `Olbrain/olbrain-sdk`'s `publish-python-sdk.yml` (no environment). There is no PyPI token secret; each release gets attestations.
