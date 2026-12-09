<?php
require __DIR__ . '/../request/b/Slugger.php';
require __DIR__ . '/../request/a/Slugger.php';
require __DIR__ . '/../request/Post.php';
echo (new Post())->permalink('Hi'), PHP_EOL;
