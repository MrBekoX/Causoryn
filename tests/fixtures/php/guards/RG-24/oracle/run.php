<?php
require __DIR__ . '/other.php';
require __DIR__ . '/../request/loader.php';
require __DIR__ . '/../request/Post.php';
echo (new Post())->title(' Hi '), PHP_EOL;
