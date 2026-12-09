<?php
require __DIR__ . '/other.php';
require __DIR__ . '/../request/src/helpers.php';
require __DIR__ . '/../request/app/Post.php';
echo (new Post())->slug(' A '), "\n";
