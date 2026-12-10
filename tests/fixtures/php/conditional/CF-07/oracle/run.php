<?php
require __DIR__ . '/other.php';
require __DIR__ . '/../request/src/class-acme-logger.php';
require __DIR__ . '/../request/src/class-file-logger.php';
echo (new File_Logger())->open(), "\n";
