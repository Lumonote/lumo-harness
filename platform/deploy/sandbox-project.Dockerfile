# Example offline build image. Supply your pinned base at build time and
# preinstall the approved dependency set here before publishing its digest.
ARG BASE=node:22-bookworm
FROM ${BASE}
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-venv make g++ git \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 10001 lumo \
    && useradd --no-create-home --uid 10001 --gid 10001 --home-dir /work lumo
ENV PYTHONDONTWRITEBYTECODE=1 npm_config_offline=true
WORKDIR /work
USER 10001:10001
RUN python3 -I -c "import zipfile" && node --version && make --version
CMD ["/bin/sh", "-c", "exec sleep 86400"]
