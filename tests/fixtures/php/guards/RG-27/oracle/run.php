<?php
require __DIR__ . '/../request/helpers.php';
require __DIR__ . '/../request/Use.php';
echo (new Use1())->go(), ' ', (new Use1())->maybe(), PHP_EOL;
