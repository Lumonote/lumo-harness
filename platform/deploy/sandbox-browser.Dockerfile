# Build this image on the isolated gateway and pin its digest in a browser profile.
# The runtime must support Chromium's non-root user namespace sandbox, writable
# private /tmp tmpfs and a read-only root. No browser port is published.
FROM mcr.microsoft.com/playwright/python:v1.66.0-noble
RUN python3 -m pip install --no-cache-dir playwright==1.66.0 \
    && groupadd --gid 10001 lumo \
    && useradd --no-create-home --uid 10001 --gid 10001 --home-dir /tmp lumo
WORKDIR /work
USER 10001:10001
RUN python3 -I -B -c "from playwright.async_api import async_playwright"
CMD ["/bin/sh", "-c", "exec sleep 86400"]
