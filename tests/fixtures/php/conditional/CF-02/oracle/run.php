<?php
require __DIR__ . '/other.php';
require __DIR__ . '/../request/src/bootstrap.php';
require __DIR__ . '/../request/app/Invoice.php';
echo (new Invoice())->total(1250), "\n";
