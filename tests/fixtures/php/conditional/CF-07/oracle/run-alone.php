<?php
require __DIR__ . '/../request/src/class-acme-logger.php';
require __DIR__ . '/../request/src/class-file-logger.php';
echo (new File_Logger())->open(), "\n";
$l = Acme_Logger::copy();
echo 'copy() builds the class declared in ', basename((new ReflectionClass($l))->getFileName()), "\n";
