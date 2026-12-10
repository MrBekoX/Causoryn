<?php
function make_app(bool $exit = true) { return 'app'; }
require __DIR__ . '/../request/lib.php';
require __DIR__ . '/../request/use.php';
echo "keeps running\n", use_it(), "\n";
