<?php
require __DIR__ . '/other.php';
require __DIR__ . '/../request/Slugger.php';
require __DIR__ . '/../request/Post.php';
echo (new \Acme\Post())->permalink('Hi'), PHP_EOL;
