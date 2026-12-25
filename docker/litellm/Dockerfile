# LiteLLM proxy for Praetor LLM (ADR 0024). The official image, pinned by tag and digest (verified
# on ghcr.io 2026-12-11), plus our configuration. Upgrade deliberately: re-verify the endpoints in
# docs/litellm-adapter.md and update both the tag and the digest.
FROM ghcr.io/berriai/litellm:v1.113.2@sha256:c4f105ce8091b5db83d35af2a6774002e446ee72b5969761be475cb9f096993a

COPY config.yaml /app/praetor-config.yaml

# The image's entrypoint runs the proxy and applies LiteLLM's own database migrations on start.
EXPOSE 4000
CMD ["--config", "/app/praetor-config.yaml", "--port", "4000"]
