set(acknowledgements "")
foreach(_ RANGE 1 1000)
  string(APPEND acknowledgements "continue\n")
endforeach()
set(acknowledgement_file "${CMAKE_CURRENT_BINARY_DIR}/fit-decoder-acknowledgements.txt")
file(WRITE "${acknowledgement_file}" "${acknowledgements}")

execute_process(
  COMMAND "${DECODER}" "${FIXTURE}"
  INPUT_FILE "${acknowledgement_file}"
  OUTPUT_VARIABLE protocol_output
  ERROR_VARIABLE decoder_error
  RESULT_VARIABLE decoder_result
)
if(NOT decoder_result EQUAL 0)
  message(FATAL_ERROR "FIT decoder failed (${decoder_result}): ${decoder_error}")
endif()

string(REPLACE "\n" ";" protocol_lines "${protocol_output}")
set(metadata_seen FALSE)
set(end_seen FALSE)
set(streamed_message_count 0)
set(reported_message_count 0)
foreach(protocol_line IN LISTS protocol_lines)
  if(protocol_line STREQUAL "")
    continue()
  endif()
  string(LENGTH "${protocol_line}" protocol_line_bytes)
  math(EXPR protocol_message_bytes "${protocol_line_bytes} + 1")
  if(protocol_message_bytes GREATER 524288)
    message(FATAL_ERROR "FIT decoder emitted a ${protocol_message_bytes}-byte protocol message")
  endif()
  string(JSON message_type GET "${protocol_line}" type)
  if(message_type STREQUAL "metadata")
    string(JSON file_type_name GET "${protocol_line}" fileTypeName)
    if(NOT file_type_name STREQUAL "activity")
      message(FATAL_ERROR "Expected activity file metadata, received ${file_type_name}")
    endif()
    string(JSON field_occurrence_count LENGTH "${protocol_line}" fieldOccurrences)
    if(field_occurrence_count LESS_EQUAL 0)
      message(FATAL_ERROR "Expected bounded field occurrence metadata")
    endif()
    string(JSON sport_name GET "${protocol_line}" sportName)
    if(NOT sport_name STREQUAL "cycling")
      message(FATAL_ERROR "Expected cycling metadata, received ${sport_name}")
    endif()
    set(metadata_seen TRUE)
  elseif(message_type STREQUAL "records" OR message_type STREQUAL "devices")
    string(JSON batch_size LENGTH "${protocol_line}" messages)
    if(batch_size GREATER 250)
      message(FATAL_ERROR "FIT decoder emitted ${batch_size} messages in one batch")
    endif()
    math(EXPR streamed_message_count "${streamed_message_count} + ${batch_size}")
  elseif(message_type STREQUAL "end")
    string(JSON reported_message_count GET "${protocol_line}" messageCount)
    set(end_seen TRUE)
  else()
    message(FATAL_ERROR "Unexpected FIT decoder message type: ${message_type}")
  endif()
endforeach()

if(NOT metadata_seen OR NOT end_seen)
  message(FATAL_ERROR "FIT decoder protocol did not include metadata and end messages")
endif()
if(streamed_message_count LESS_EQUAL 250)
  message(FATAL_ERROR "FIT decoder fixture did not exercise multiple batches")
endif()
if(NOT streamed_message_count EQUAL reported_message_count)
  message(
    FATAL_ERROR
    "FIT decoder streamed ${streamed_message_count} messages but reported ${reported_message_count}"
  )
endif()

file(SIZE "${FIXTURE}" fixture_size)
math(EXPR truncated_size "${fixture_size} - 16")
file(READ "${FIXTURE}" truncated_fixture_content LIMIT "${truncated_size}")
set(truncated_fixture "${CMAKE_CURRENT_BINARY_DIR}/truncated.fit")
file(WRITE "${truncated_fixture}" "${truncated_fixture_content}")
execute_process(
  COMMAND "${DECODER}" "${truncated_fixture}"
  INPUT_FILE "${acknowledgement_file}"
  OUTPUT_VARIABLE truncated_output
  ERROR_VARIABLE truncated_error
  RESULT_VARIABLE truncated_result
)
if(NOT truncated_result EQUAL 0)
  message(FATAL_ERROR "FIT activity with complete records should recover: ${truncated_error}")
endif()
string(REPLACE "\n" ";" truncated_lines "${truncated_output}")
list(GET truncated_lines 0 truncated_metadata)
string(JSON recovery_error GET "${truncated_metadata}" recoveryError)
if(recovery_error STREQUAL "")
  message(FATAL_ERROR "Recovered truncated activity did not report its decode warning")
endif()

set(climbing_fixture "${CMAKE_CURRENT_LIST_DIR}/../../../src/fit/fixtures/climbing.fit")
set(climbing_acknowledgements "${CMAKE_CURRENT_BINARY_DIR}/climbing-acknowledgements.txt")
file(WRITE "${climbing_acknowledgements}" "continue\ncontinue\ncontinue\ncontinue\ncontinue\ncontinue\ncontinue\ncontinue\n")
execute_process(
  COMMAND "${DECODER}" "${climbing_fixture}"
  INPUT_FILE "${climbing_acknowledgements}"
  OUTPUT_VARIABLE climbing_output
  COMMAND_ERROR_IS_FATAL ANY
)
string(REPLACE "\n" ";" climbing_lines "${climbing_output}")
set(split_count 0)
foreach(climbing_line IN LISTS climbing_lines)
  if(climbing_line STREQUAL "")
    continue()
  endif()
  string(JSON climbing_type GET "${climbing_line}" type)
  if(climbing_type STREQUAL "workout-structure")
    string(JSON climbing_message_count LENGTH "${climbing_line}" messages)
    math(EXPR climbing_message_last "${climbing_message_count} - 1")
    foreach(climbing_message_index RANGE 0 ${climbing_message_last})
      string(JSON climbing_message_type GET "${climbing_line}" messages ${climbing_message_index} messageType)
      if(NOT climbing_message_type STREQUAL "split")
        message(FATAL_ERROR "Split-only activity unexpectedly streamed ${climbing_message_type}")
      endif()
      math(EXPR split_count "${split_count} + 1")
      string(JSON start_time GET "${climbing_line}" messages ${climbing_message_index} raw start_time)
      string(JSON end_time GET "${climbing_line}" messages ${climbing_message_index} raw end_time)
      string(JSON grade GET "${climbing_line}" messages ${climbing_message_index} raw climb_grade_value)
      string(JSON send GET "${climbing_line}" messages ${climbing_message_index} raw climb_send)
      string(JSON falls GET "${climbing_line}" messages ${climbing_message_index} raw num_falls)
      string(JSON split_index GET "${climbing_line}" messages ${climbing_message_index} raw message_index)
      math(EXPR expected_split_index "${split_count} - 1")
      if(NOT split_index STREQUAL "${expected_split_index}")
        message(FATAL_ERROR "Expected split message_index ${expected_split_index}, got ${split_index}")
      endif()
      if(NOT start_time MATCHES "^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T" OR
         NOT end_time MATCHES "^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T")
        message(FATAL_ERROR "Split start_time and end_time must be ISO timestamps")
      endif()
      if(NOT grade STREQUAL "6")
        message(FATAL_ERROR "Expected climb_grade_value 6, got ${grade}")
      endif()
      if(expected_split_index EQUAL 0 AND NOT send STREQUAL "0")
        message(FATAL_ERROR "Expected first split climb_send 0, got ${send}")
      endif()
      if(expected_split_index EQUAL 0 AND NOT falls STREQUAL "1")
        message(FATAL_ERROR "Expected first split num_falls 1, got ${falls}")
      endif()
      if(expected_split_index EQUAL 1 AND NOT send STREQUAL "1")
        message(FATAL_ERROR "Expected second split climb_send 1, got ${send}")
      endif()
      if(expected_split_index EQUAL 1 AND NOT falls STREQUAL "0")
        message(FATAL_ERROR "Expected second split num_falls 0, got ${falls}")
      endif()
      if(NOT falls MATCHES "^[01]$")
        message(FATAL_ERROR "Expected raw num_falls on each split, got ${falls}")
      endif()
    endforeach()
  endif()
endforeach()
if(NOT split_count EQUAL 2)
  message(FATAL_ERROR "Expected two climbing splits, got ${split_count}")
endif()

set(invalid_fit_file "${CMAKE_CURRENT_BINARY_DIR}/invalid.fit")
file(WRITE "${invalid_fit_file}" "not a FIT file")
execute_process(
  COMMAND "${DECODER}" "${invalid_fit_file}"
  OUTPUT_VARIABLE invalid_output
  ERROR_VARIABLE invalid_error
  RESULT_VARIABLE invalid_result
)
if(NOT invalid_result EQUAL 3)
  message(FATAL_ERROR "Malformed FIT input should return 3, got ${invalid_result}: ${invalid_error}")
endif()

execute_process(
  COMMAND "${DECODER}" "${CMAKE_CURRENT_BINARY_DIR}/missing.fit"
  OUTPUT_VARIABLE missing_output
  ERROR_VARIABLE missing_error
  RESULT_VARIABLE missing_result
)
if(NOT missing_result EQUAL 1)
  message(FATAL_ERROR "Missing FIT file should remain an operational error (1), got ${missing_result}: ${missing_error}")
endif()
