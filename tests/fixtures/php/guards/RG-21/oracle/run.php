<?php
require __DIR__ . '/other.php';
require __DIR__ . '/../request/loader.php';
require __DIR__ . '/../request/Post.php';
echo (new \Acme\Post())->permalink('Hi'), PHP_EOL;
