# Empties Management System - runs on any cloud that runs containers
# (AWS, Azure, Google Cloud, Railway, Render, Fly.io, DigitalOcean, any Linux VM).
FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    EMS_DATA=/data \
    EMS_UTC_OFFSET=+05:30 \
    PORT=8000

WORKDIR /app
COPY server ./server
COPY frontend ./frontend

# run as a normal user; mount a persistent volume at /data (docker-compose, or the platform's dashboard)
RUN useradd --create-home --uid 10001 ems && mkdir -p /data && chown ems:ems /data
USER ems
EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=3s CMD python -c "import os,urllib.request;urllib.request.urlopen('http://127.0.0.1:%s/healthz' % os.environ.get('PORT','8000'))" || exit 1

CMD ["python", "server/server.py"]
