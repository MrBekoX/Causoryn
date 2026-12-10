<?php
require __DIR__ . '/other.php';
require __DIR__ . '/../request/app/Loader.php';
echo (new Widget())->render(), "\n";
