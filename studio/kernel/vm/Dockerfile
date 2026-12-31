ARG CAD_IMAGE=pero-cad-kernel:local
ARG TOOLS_IMAGE=pero-qemu:tools
ARG DISK_IMAGE=pero-qemu:disk
FROM ${CAD_IMAGE} AS cad
FROM ${DISK_IMAGE} AS disk

# Импортируем только зависимости образа. Кэш гостя доступен только для чтения.
FROM cad AS cache
RUN --network=none env -i HOME=/tmp OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1 \
    /usr/local/bin/python -I -X pycache_prefix=/tmp/code -c 'import cadquery' \
    && test -n "$(find /tmp/code -type f -name '*.pyc' -print -quit)" \
    && test -z "$(find /tmp/code -type f ! -name '*.pyc' -print -quit)"

FROM ${TOOLS_IMAGE} AS bundle
COPY bundle.sh /src/bundle.sh
RUN sh /src/bundle.sh

FROM ${TOOLS_IMAGE} AS boot
COPY build-init.sh init.sh /src/
COPY --from=disk /vm/cad.sha256 /src/base.sha256
COPY --from=cad /app/requirements-linux-py312.txt /src/
COPY --from=cad /app/pero_geometry/__init__.py /app/pero_geometry/execute.py \
    /app/pero_geometry/motion.py /app/pero_geometry/placement.py /app/pero_geometry/profile.py \
    /app/pero_geometry/scene.py /app/pero_geometry/solids.py /early/app/pero_geometry/
COPY --from=cache /tmp/code/ /early/app/code/
RUN --network=none grep -Fq 'pycache_prefix=/app/code' /src/init.sh && sh /src/build-init.sh

FROM disk
COPY --from=bundle /bundle/usr/ /usr/
COPY --from=boot /out/ /vm/
COPY start.sh /vm/
ENV HOME=/tmp
USER 65532:65532
WORKDIR /vm
ENTRYPOINT ["/bin/sh", "/vm/start.sh"]
