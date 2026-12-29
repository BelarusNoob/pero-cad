FROM python:3.12-slim-bookworm@sha256:632b142d1919e68b62ff253ce73cec78dc0ea7ae7809f096f50e36311ac3d0b2
RUN test "$(dpkg --print-architecture)" = amd64 \
    && sed -i 's|http://deb.debian.org|https://deb.debian.org|g' /etc/apt/sources.list.d/debian.sources \
    && apt-get update \
    && apt-get install -y --no-install-recommends libgl1 libglu1-mesa libxrender1 libxext6 libsm6 libfontconfig1 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements-linux-py312.txt ./
RUN python -I -m pip --isolated --disable-pip-version-check install \
        --index-url https://pypi.org/simple --no-cache-dir --no-compile \
        --only-binary=:all: --require-hashes -r requirements-linux-py312.txt \
    && python -I -m pip check

ENV HOME=/tmp OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1 PYTHONDONTWRITEBYTECODE=1
COPY pero_geometry/__init__.py pero_geometry/profile.py pero_geometry/scene.py \
    pero_geometry/solids.py pero_geometry/motion.py pero_geometry/placement.py ./pero_geometry/
COPY pero_geometry/execute.py ./pero_geometry/
USER 65532:65532
CMD ["/usr/bin/env", "-i", "HOME=/tmp", "OPENBLAS_NUM_THREADS=1", "OMP_NUM_THREADS=1", "PATH=/usr/local/bin:/usr/bin:/bin", "/usr/local/bin/python", "-I", "-B", "-u", "/app/pero_geometry/execute.py"]
