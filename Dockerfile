FROM python:3.13-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt \
    && useradd --uid 10001 --create-home framesync \
    && install -d -o 10001 -g 10001 /data /photos
COPY --chown=10001:10001 config.example.conf /data/config.conf
COPY src ./src
COPY web ./web
USER 10001:10001
ENV PYTHONUNBUFFERED=1 FRAME_SYNC_HOST=0.0.0.0 FRAME_SYNC_CONFIG=/data/config.conf FRAME_SYNC_STATUS=/data/status.json
EXPOSE 8765
CMD ["python", "src/web_backend/api.py"]
