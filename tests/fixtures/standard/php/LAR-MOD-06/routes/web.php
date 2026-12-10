<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;

Route::middleware('auth')->get('/a', [UserController::class, 'index']);
Route::prefix('p')->get('/b', [UserController::class, 'index']);
Route::prefix('p')->name('n.')->middleware('auth')->post('/c', [UserController::class, 'store']);
