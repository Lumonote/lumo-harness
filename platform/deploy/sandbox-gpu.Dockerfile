# Provide an approved, digest-pinned CUDA image containing Python 3,
# the required compute libraries and no declared VOLUME. GPU drivers
# and nvidia-smi are supplied by the node's NVIDIA container runtime.
ARG CUDA_BASE
FROM ${CUDA_BASE}
ENV PYTHONDONTWRITEBYTECODE=1
WORKDIR /work
USER 10001:10001
RUN python3 -I -c "import zipfile" && /bin/sh -c "command -v sleep"
CMD ["/bin/sh", "-c", "exec sleep 86400"]
