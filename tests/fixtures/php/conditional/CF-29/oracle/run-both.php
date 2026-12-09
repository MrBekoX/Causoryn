<?php
// two plugins that define the same constant: the second define() is a warning and the constant keeps the first value
require __DIR__ . '/../request/pc1/c1.php';
require __DIR__ . '/../request/pc2/c2.php';
echo c1_run(), "\n";
echo c2_run(), "\n";
