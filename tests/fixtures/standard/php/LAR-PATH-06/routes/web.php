<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;

Route::get('/dup', [UserController::class, 'index']);
Route::get('/dup', [UserController::class, 'show']);
