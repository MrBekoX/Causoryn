<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;
use App\Http\Controllers\PostController;

Route::get('/', [UserController::class, 'index']);
Route::get('', [UserController::class, 'create']);
Route::get('users', [UserController::class, 'show']);
Route::get('/users/{id}/', [UserController::class, 'show']);
Route::get('/posts/{slug?}', [PostController::class, 'show']);
Route::get('//double//slash', [UserController::class, 'edit']);
