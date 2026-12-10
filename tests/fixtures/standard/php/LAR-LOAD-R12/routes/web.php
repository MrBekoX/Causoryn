<?php

use App\Http\Controllers\AController;
use Illuminate\Support\Facades\Route;

Route::get('/dashboard', [AController::class, 'index']);
