ARG CAD_IMAGE=pero-cad-kernel:local
ARG TOOLS_IMAGE=pero-qemu:tools
ARG DISK_IMAGE=pero-qemu:disk
FROM ${CAD_IMAGE} AS cad
FROM ${DISK_IMAGE} AS disk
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
RUN sh /src/build-init.sh

FROM disk
COPY --from=bundle /bundle/usr/ /usr/
COPY --from=boot /out/ /vm/
COPY start.sh /vm/
ENV HOME=/tmp
USER 65532:65532
WORKDIR /vm
ENTRYPOINT ["/bin/sh", "/vm/start.sh"]
