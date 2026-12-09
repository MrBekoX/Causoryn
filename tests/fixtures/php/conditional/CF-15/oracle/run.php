<?php
require __DIR__ . '/wp.php';
require __DIR__ . '/other.php';
require __DIR__ . '/../request/my-queue.php';
echo my_queue_push(), "\n";
