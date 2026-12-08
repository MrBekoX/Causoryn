<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\StatusController;

Route::get('/healthz', [StatusController::class, 'healthz']);
Route::get('/status', [StatusController::class, 'index']);
