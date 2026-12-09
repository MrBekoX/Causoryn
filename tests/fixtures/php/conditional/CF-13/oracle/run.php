<?php
require __DIR__ . '/other.php';
require __DIR__ . '/../request/loader.php';
echo (new Sync_Job())->run(), "\n";
