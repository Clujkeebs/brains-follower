FROM python:3.11-slim

WORKDIR /app

COPY requirements.txt requirements-gpu.txt ./
RUN ["python3", "-m", "pip", "--no-cache-dir", "install", "-r", "requirements.txt", "-r", "requirements-gpu.txt"]

COPY handler.py ./

CMD ["python", "-u", "handler.py"]
