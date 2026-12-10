<?php
require __DIR__ . '/other.php';
require __DIR__ . '/../request/src/lib.php';
require __DIR__ . '/../request/src/user.php';
echo outside(), "\n", (new Own_Child())->go(), "\n", (new Own_User())->fromTrait(), "\n";
