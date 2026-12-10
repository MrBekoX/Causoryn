<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;

// Route::get('/commented', [UserController::class, 'index']);
/* Route::get('/block', [UserController::class, 'index']); */
$text = "Route::get('/string', [UserController::class, 'index']);";
$doc = <<<'TXT'
Route::get('/heredoc', [UserController::class, 'index']);
TXT;
Route::get('/real', [UserController::class, 'show']);
