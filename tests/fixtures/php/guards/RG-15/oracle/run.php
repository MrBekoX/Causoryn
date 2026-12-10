<?php
require __DIR__ . '/other.php';
require __DIR__ . '/../request/Contract.php';
require __DIR__ . '/../request/Post.php';
echo (new Post())->go(), PHP_EOL;
