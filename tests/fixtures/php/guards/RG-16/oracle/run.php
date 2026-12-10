<?php
require __DIR__ . '/other.php';
try { require __DIR__ . '/../request/Slugger.php'; } catch (RuntimeException $e) { }
require __DIR__ . '/../request/Post.php';
echo (new Post())->permalink('Hi'), PHP_EOL;
