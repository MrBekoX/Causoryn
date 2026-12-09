<?php
// another plugin, loaded first, declares its own Slugger
require __DIR__ . '/other.php';
require __DIR__ . '/../request/Slugger.php';
require __DIR__ . '/../request/Post.php';
require __DIR__ . '/../request/Page.php';
echo (new Post())->permalink('Hello'), PHP_EOL;
echo (new Page())->label(), PHP_EOL;
