<?php
require __DIR__ . '/other.php';
require __DIR__ . '/../request/Status.php';
require __DIR__ . '/../request/Page.php';
echo (new Page())->badge(), PHP_EOL;
