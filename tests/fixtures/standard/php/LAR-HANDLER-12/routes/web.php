<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\{UserController, PostController};

Route::get('/users', [UserController::class, 'index']);
Route::get('/posts', [PostController::class, 'index']);
